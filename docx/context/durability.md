# 写入 / 共享 / 内存：billion-context 的处理与本案取舍

> 本文补充 data-model.md 与 compaction.md 未展开的三条工程轴：**写给磁盘时怎么不坏**（写入）、
> **同一份状态被谁看见、谁可以写**（共享）、**内存状态怎么增长、怎么避免别名污染**（内存）。
> 上游事实来自 `external/billion-context`（`kernel/src/persist/store.ts`、`kernel/src/state.ts`、
> `kernel/src/sync.ts`、`docs/architecture/storage.zh-CN.md`、`docs/session-identity.zh-CN.md`）。
> 结论先行：**机制照搬，策略按本项目改写**。

## 0. 一句话分工

billion-context 把持久化切成两半，并且把这条界线写进了代码注释（`kernel/src/persist/index.ts`）：

- **store = MECHANISM**：原子写、rename、重试、debounce、序列化、发现、容忍坏文件。
- **下游 = POLICY**：目录从哪来、schema 版本、payload 形状、校验、加载时机。

它还有一条硬规则：**store 永不删文件**（只写、只覆盖、只治理自己的临时文件）。

SwarmFlow 已经天然是这个形状（`ContextStore` 接口 + `JsonlContextStore` 实现 + `session.ts` 决定目录与时机），
所以本节不需要新建抽象，只需要把 mechanism 一侧补齐到与 bili 同等强度。

## 1. 写入轴

### 1.1 bili 的做法（逐条）

| # | 机制 | 实现要点 | 不这么做会怎样 |
| --- | --- | --- | --- |
| W-1 | **temp + fsync + rename** | `atomicWriteDurable`：`open(tmp,"w")` → write → `fsyncSync(handle)` → close → `rename(tmp, dest)` | 掉电后留下「大小正确但内容全零」的文件（VDL=0），JSON.parse 得到空串或半截数据 |
| W-2 | **每次重试都用全新 tmp 名** | `tempPath()` 带 `<pid>-<seq>` | Windows 上失败的清理会留下 delete-pending 的路径，复用同名会烧掉后续所有重试 |
| W-3 | **每次重试都重新 mkdir** | 写前 `mkdir(dirname,{recursive:true})` | 外部清扫进程可能刚好删掉刚建好的目录 |
| W-4 | **瞬态错误退避重试** | `TRANSIENT={EPERM,EBUSY,EACCES,ENOENT,ENOTDIR}`，`min(50ms·2^i, 1600ms)`，默认 6 次 | 杀毒/索引服务短暂占用句柄就把一次提交判死 |
| W-5 | **写链按 id 串行，且失败不断链** | `prev.catch(()=>{}).then(...)`，`.finally().catch(()=>{})` | 一次 reject 让后续所有写永久失败（promise 链中毒），并产生 unhandledRejection |
| W-6 | **提交栅栏（fence）** | 写入前取 `baseSeq`，rename 前同步块内再校验 | 并发写同一 id 时旧内容覆盖新内容（last-writer-wins 倒退） |
| W-7 | **flush 有同步版本** | `flushSync` 用 `Atomics.wait` 同步退避 | 进程退出/内存淘汰路径上没有机会 await |
| W-8 | **溢写而不是丢数据** | 重试窗口耗尽写 `<name>.fb.json` 旁路文件，加载时按 `savedAt` 取最新 | 把用户数据丢在磁盘之外 |
| W-9 | **发现式加载，永不抛** | `loadAll()` 跳过 `.tmp-*`、异族文件、坏 JSON、文件名与 id 不符者，只 warn | 一个坏文件让整个会话起不来 |

### 1.2 本案的落地（已实现）

写入机制已按职责拆成三个文件：`fsretry.ts`（退避重试）、`atomic.ts`（temp+fsync+rename）、`jsonl.ts`（日志/归档/meta/归属标记的具体布局）。

| bili | SwarmFlow | 位置 |
| --- | --- | --- |
| `atomicWriteDurable` | `writeAtomicDurable(filePath, payload)`：`.tmp-<base>-<pid>-<tick>-<attempt>` → mkdir → write → `handle.sync()` → close → rename；失败 `rm` 临时文件后按瞬态退避 | `src/context/storage/atomic.ts:13` |
| 追加写 | `appendDurable(filePath, payload)`：`openAppend`（`r+`，缺失时 `w+`）→ `repairedOffset()` 截掉崩溃残行得到起点 → 定长 `writeAt` → `sync()` → close；失败先 `truncate` 回起点再退避重试 | `src/context/storage/jsonl.ts:52` |
| 写队列不中毒 | `private readonly queue = new SerialRunner()`：`enqueue` 只是 `queue.run(task)`，排队/串行/在飞三件事由原语表达，调用方仍拿到真实 reject | `src/context/storage/jsonl.ts:157`、`src/context/storage/serial.ts:6` |
| 一次性读完并重放 | `readSnapshot(): Promise<ContextSnapshot>` 返回 `{ entries, lastSeq, checkpoints, warnings }`；`readAll` 委托它；checkpoint 有内存缓存，写入 checkpoint 时失效 | `src/context/storage/jsonl.ts:235`、`:289` |
| 归档只读回放 | `readArchive(checkpointId)`：ENOENT→`null`（让加载期按坏 checkpoint 处理） | `src/context/storage/jsonl.ts:328` |
| 流式读取 | `readRecords()` 是 `AsyncGenerator<JsonlRecord>`：边读边解析、峰值只与单行相关，`finally` 里关 reader/stream；中间坏行报 `corrupt JSONL at line N`，只有末行允许截断 | `src/context/storage/jsonl.ts:157` 起 |
| 归属标记 | `readSession()`/`writeSession()` 走 `session.json`：缺失返回 `null`、内容非法判 `DataCode.ContextLogCorrupt`，写入复用 `writeAtomicDurable` | `src/context/storage/jsonl.ts:383`、`:413` |
| 目录锁 | `DirectoryLock.acquire(dir)`：`mkdir(.lock)` 原子获取 + `owner.json` + 心跳 `utimes` + 僵尸接管 | `src/context/storage/lock.ts:58` |

差异化取舍：

- **不做 debounce**。日志是 append-only 记录流，每次 `log.flush()` 已经是一次批量追加，再加 debounce 只会让「已提交但未落盘」的窗口变大。
- **不做溢写旁路文件**。bili 的 `.fb.json` 是为「内存淘汰/同步关闭」这类没有重试机会的路径准备的；本项目的 flush 全部走 `await`，耗尽重试就是真失败，应当向上报错而不是写第二份真源。
- **不做文件名发现 / 异族文件跳过**。目录由 `session.ts` 独占（`~/.sf/sessions/<id>/context/`），不需要从目录里反推身份。
- **meta.json 降级为诊断缓存**：`readMeta()` 任何异常都返回 `null`，恢复只信 `log.jsonl` 重放（对齐 bili「kstate 只是平行第二真源，存活字段以 code 为准」）。

### 1.3 与日志层的配合

`src/context/log.ts` 的写入语义按「先算后改」重排，保证「要么全进、要么全不进」：

- `appendMany` 两阶段：先 `prepare`（分配 id/msgRef、取时间戳）与 `prepareForPersistence` 全部算完，再统一 `nextSeq()` 生成记录，最后才推进内存数组。任一条变换抛错，内存与 `pending` 都不留痕（测试：`tests/context/log.test.ts`）。
- `patchFlags` 改为**替换对象**而不是原地改写：已经取出的投影快照必须保持稳定（`pipeline.md` C-2）。
- `replace(source)` 用 `source.lastSeq` 而不是条目数恢复 seq 域（seq 属于记录级：patch/truncate/checkpoint 也占号），
  并且在 `pending` 非空**或有写盘正在进行**时拒绝替换——后者以前漏了：记录已经从 `pending` 取走、正在
  `store.append`，整体替换会让在飞记录重新出现在日志里，同时 seq 从旧值续号造成重复。
- `flush()` 只剩一行：`return this.writer.run(() => this.drain())`。排队、串行、在飞由 `SerialRunner` 表达
  （`run(task)` + `busy`），不再有 `flushChain` 与 `writing` 两份手写状态。以前是「先 `await flushChain`
  再取 pending」：同一 tick 里的第二个 flush 会读到赋值前的旧链，于是两个 drain 叠在一起——第一个写失败
  回填时，第二个已经落盘，文件里的 seq 顺序就倒了。
- drain 内部**失败回填**（`requeue(batch)` → `this.pending = [...batch, ...this.pending]`）而不是丢弃，然后抛出。
  回填与「清空 pending」发生在同一个串行任务里，因此不会有别的批次抢在回填批之前落盘。
  放回而非丢弃是安全的：seq 已分配，重复写入自身幂等（upsert 按 id 覆盖）。
- `appendDurable` **追加前先截掉崩溃残行**（`repairedOffset`）。残行只在文件末位时读取端才容忍，
  一旦在它后面追加，它就变成中间坏行，之后每次读取都判整份日志损坏。
- `appendDurable` **失败先回滚到本次追加的起点**。写了一半才失败（ENOSPC/EIO）时，直接重试会把整批
  再追加一遍，那一截残片就成了文件中间的坏行，下次读取会判定整份日志损坏（只有末行允许截断）。
  「写成功但 `sync()` 失败」同样要回滚，否则重试产生重复记录——重复的 `checkpoint` 会让装载直接报
  `DataCode.ContextCheckpointMismatch`。这段回滚是**唯一**能防止「日志永久损坏」的代码，删掉不会立刻报错，
  只会在下一次写失败时把整份会话变成不可装载。

### 1.4 写入路径的所有权划分

三条不变量，各自只有一个所有者（I-16）：

| 不变量 | 所有者 | 说明 |
| --- | --- | --- |
| 批次顺序（哪一批先写） | `src/context/log.ts` 的 `writer: SerialRunner` | `flush()` 任务串行；同一 tick 的第二个 flush 排在第一个之后 |
| 同一文件的字节顺序 | `src/context/storage/jsonl.ts` 的 `queue: SerialRunner` | `append` / `writeArchive` / `writeMeta` 共用同一实例，实例不可分裂；跨文件（log/archive/meta）的先后不是不变量——任一侧先落盘，加载期都能恢复 |
| 追加的原子性（写一半怎么办） | `appendDurable` 的 capture → write+sync → 失败 `truncate` | 回滚点由本次尝试自己记录，重试不得继承上一次的起点 |
| 提交点与产物同批 | `src/context/log.ts` 的 `commitCompaction()` | upsert + patch + checkpoint 拼成同一个 `store.append` 批，checkpoint 在批内最后一条；`writer.run` 内先 `drain()` 再写，并发 flush 不会把旧记录写到提交点之后；落盘成功后才改内存（I-19） |

`SerialRunner`（`src/context/storage/serial.ts`）是这两处顺序实现的唯一来源：`run(task)` 排队执行，
`busy` 表达「有任务未结束」（在返回给调用方的 promise 上递减，与 `await` 返回严格同步），
一次失败不毒化后续任务。硬约束：**改动追加写的实现前，必须先补一条能覆盖回滚分支的测试**。

## 2. 共享轴

### 2.1 bili 的做法

- **数据面无分区**：同 host 的多个 bili 实例读写同一组目录（会话记录、content-store、state 目录），任一存活实例可读取任意会话；控制面（lane）感知，数据面不分区。
- **多实例安全只靠**回环门禁 + home 目录权限，多用户 host 不成立（`docs/technical-notes.zh-CN.md` #1724）。
- **重启 drain 竞态**用快照计数器守卫（拒绝陈旧会话写）+ union-on-write + 自重启顺序修复。
- **身份是三层裁决**：附着（请求属于哪条存储链，全前缀哈希链匹配）→ 块有效性（kernel 按消息 id **存在性**判 active/inactive）→ 环境（system prompt/tools/model **永不进哈希**）。
- **派生子会话不复制任何东西**：只记 `parentConversationId` 与只读 `derivedFrom`，检索沿父链回退（带环保护，深度上限 8），父会话永不被修改。

### 2.2 本案的落地

本项目是**单进程单写者**，跨进程排他靠目录锁，会话归属靠 `session.json`。共享轴要守住「谁定义可折叠/可投影/可检索」「哪个进程能装载这个目录」「子会话怎么复用」三件事：

- **进程内**：`SerialRunner` 保证同一份日志的写入串行（批次顺序 + 字节顺序，见 §1.4）。
- **跨进程**：`DirectoryLock` 用 `mkdir(.lock)` 原子获取，`owner.json` 记 pid/host/sessionId，心跳 `utimes` 续租；同 host 的死 pid 立即接管，其余等 `staleMs`。装载失败抛 `DataCode.ContextLockHeld`（含持有者 pid/host/since），不会静默双写。
- **归属**：`session.json` 写一次 `{version,sessionId,createdAt}`；目录已属于别的 session 时抛 `DataCode.ContextSessionMismatch`，不做「覆盖/合并」的猜测。
- **释放顺序**：`close()` 先 `flush()` 再放锁——先放锁会让别的进程在本次记录还没落盘时读到旧日志。

| 问题 | 本案答案 | 位置 |
| --- | --- | --- |
| 哪些条目可折叠 | 唯一定义：`selectFoldableEntries(entries, options)` | `src/context/window.ts:120` |
| 哪些条目可投影 | 唯一定义：`buildActiveContextView(...).visible`；投影把 `archived` 一律视为不可见 | `src/context/window.ts:60`、`src/context/projection/api.ts` |
| 哪些条目可检索 | `buildSearchDocuments(entries, checkpoints, archiveDir?)`：summary 只收活跃的，entry 收全部有正文的（含归档） | `src/context/search.ts:162` |
| 检索入口 | `createContextSearchProvider({ log, store, archiveDir })`，每次 search 重新组装（压缩提交后无需重建索引） | `src/context/search.ts:214` |
| 子会话复用 | 只传 `(log, store)` 引用，不复制条目；归档路径由 `archiveDir` 拼出 | `src/context/session.ts` |
| 谁能装载目录 | `DirectoryLock`（跨进程）+ `session.json`（归属）：缺省在未注入 store 时自动加锁 | `src/context/storage/lock.ts:58`、`src/context/session.ts` |

与 bili 的对应关系：

- bili 的「是否可折叠只有一个定义」（`unit-projection`，#3236）→ 本案 `selectFoldableEntries`，避免「推荐侧 advertise 出 apply 侧必拒的范围」造成的振荡。
- bili 的「块有效性 = 消息存在性」→ 本案 `validateCheckpoints`：checkpoint 只在 marker、compact_context、summary、覆盖 id、归档 id 集合**全部对齐**时保留。
- bili 的「环境不进身份」→ 本案不引入身份，直接用目录（`~/.sf/sessions/<sessionId>/context/`）。
- bili 的「父链只读回退」→ 本案 Phase 1 不做（见 §4）。

### 2.3 明确不做的事

- 不做单写者之外的并发保证：多个进程同时打开同一目录不保证正确（与 bili 数据面无分区同构，但本项目不做实例注册表/看门狗）。
- 不做 lane/attach 门禁：没有常驻代理进程，也就没有「复用哪个代理」的问题。
- 不做全前缀哈希链身份匹配：会话由调用方给定 id，日志目录即身份。

## 3. 内存轴

> **OOM 面的实测结论**（5000/20000 轮日志，逐条唯一正文各 2KB，`node --expose-gc` 分阶段强制 GC 后取 heapUsed）：
> 常驻内存 ≈ **1.7 × 正文总量**（20000 轮 = 60000 条 / 76.8MB 正文 → 45.2MB 常驻），这是真源本身，不可省；
> `buildSearchDocuments` 只增加约 **2.5%**（文档对象共享 entry 的字符串，不复制正文）；一次 `rankSearchDocuments`
> 的瞬时峰值 ≈ **37% 正文量**（20000 轮时 +28.6MB），来源是对每个文档 `text.toLowerCase()` 的临时副本与命中数组——
> GC 后可完全回收，是**瞬时**而非泄漏。因此 OOM 风险不来自压缩/检索，而来自「日志本身无上界」：本项目不做物理删除
> （归档只打 `archived`），超长会话最终受限于运行时长而非结构；`readRecords` 已改为**流式逐行**解析（整文件 `readFile`
> + `split` 会在内存里同时驻留两份全文）。若将来需要真正有界，方向是「关闭的 checkpoint 落盘后释放正文」而不是加 GC。
>
> **检索索引复用后复测**（60000 条 / 114MB 文本）：`SearchDocument` 数组一次性常驻 **+11.1MB**（约正文的 10%，
> 是文档对象本身，之后按 `revision` 复用）；同 revision 的第二次检索 **+0.0MB / 24ms**（旧实现每次都全量重组）；
> 纯 CJK 查询 **+0.0MB**（不做大小写折叠）；含大写语料的 ASCII 查询 **+0.0MB / 108ms**（语料远超折叠缓存预算，
> 缓存填满即整体停用，不留半份垃圾）；小会话（2000 条 / 3.8MB）整份装得下缓存时 `fold cold 6ms → warm 2ms`，
> 常驻 **+7.8MB**（小写副本约正文 2×）。

### 3.1 bili 的做法

| # | 机制 | 实现要点 |
| --- | --- | --- |
| M-1 | **状态深拷贝** | `syncBlocks` 不只 `{...state}`：blocks 逐字段展开，`directMessageIds`/`effectiveMessageIds`/`directBlockIds` 各复制数组，`messageRefs` 双 map、`tokenSnapshot`、`nudge.anchors`、`stats`、`absorbed`、`rules` 全部复制；调用方入参永不被 mutate |
| M-2 | **每轮重建可见视图** | 折叠不删数据，`prune` 每轮从 state + messages 重新算出 wire 视图；不维护增量视图 |
| M-3 | **按在场消息裁剪快照** | `tokenSnapshot` 按「当前消息的 ref」裁剪，避免随会话长度无界增长 |
| M-4 | **有界计数器** | `survivedCount` 单调、`generation` 由 `promotionThreshold` 派生；`nudge` 节拍是固定 50K 增长步，刻意不随窗口缩放 |
| M-5 | **无 gc()** | 按龄失活曾导致上游记忆静默丢失，已移除；块只由「是否仍被子块消费 / expanded / retired」决定 active |
| M-6 | **打死别活的顺序** | 被子块消费 → inactive；用户 decompress 过（`expanded`）→ 保持 inactive 防重复折叠；`retired` → **强制 active**（内容已 prune，误去活会导致 orphan GC 回收内容） |
| M-7 | **tags/时间戳只读存储值** | `stampTimestamps` 只对真正新到达的 id 铸一次并存进 `state.tsStamps`；渲染只读存储值，绝不 `Date.now()`，重放字节相同 → 前缀缓存不崩 |
| M-8 | **合成身份不占号** | `acp_retrieved_*` 临时消息不占 ref、不占 stamp、不进 fold space |

### 3.2 本案的落地

| bili | SwarmFlow | 位置 |
| --- | --- | --- |
| M-1 深拷贝 | 日志条目在 `patchFlags` 时**替换对象**，已取出的快照不被后续修改影响；`MemoryStore.writeArchive` 在测试里 `structuredClone` | `src/context/log.ts:115`、`tests/context/helpers.ts` |
| M-2 每轮重建视图 | `buildActiveContextView` 每轮从 `entries` 重算；压缩与检索都不缓存视图 | `src/context/window.ts:60` |
| M-3 裁剪无界快照 | 本案无 `tokenSnapshot`；唯一按会话增长的结构是 `entries` 本身（真源，必须保留） | — |
| M-4 有界计数器 | 自动压缩计数从 `Map<turn, count>` 改为 `autoTurn + autoCount` 两个标量，换 turn 归零；`contextId` 由 `compactIndex` 派生，不再依赖 16 位随机空间 | `src/context/compact/flow.ts` |
| M-6 状态优先级 | 加载期修复的顺序就是这个思想：先判「这个 checkpoint 还成立吗」，不成立才打 `discarded`；`discarded` 的 summary 不再覆盖任何条目 | `src/context/session.ts`、`src/context/window.ts:29` |
| M-5 无 gc | 本项目的「失活」只有 `archived`/`discarded` 两个布尔位，都由压缩提交或加载期修复写入，没有按龄失效 | `src/context/storage/types.ts` |
| M-7 时间戳只读存储值 | `appendMany` 的 `prepare` 只对缺 `timestamp` 的条目取一次 `Date.now()`；重放只读日志值 | `src/context/log.ts` |
| M-8 合成身份不占号 | 检索命中回传的是历史 id，不新造 entry；`search_context` 只读 | `src/context/search.ts` |
| — 检索复用 | 文档对象按 `revision` + 条目对象身份复用（原地改内容不算变化），checkpoint 集合变则全量作废；折叠文本走有界 LRU，整份语料装不下时直接停用 | `src/context/search.ts` |

## 4. 不采用项与理由

| bili 机制 | 不采用的理由 |
| --- | --- |
| SQLite + kstate 双真源 | 本项目单进程单写者，JSONL 可直接排查/手工修复；双真源带来的对齐成本高于收益 |
| debounce 合并写 | 日志已是批量 flush；debounce 只会扩大「已提交未落盘」窗口 |
| 溢写 `.fb.json` | 本项目所有 flush 都可 await，重试耗尽就是真失败，应上报而非写第二份真源 |
| 实例注册表 / lane 分区 / 看门狗 | 无跨进程共享需求 |
| 全前缀哈希链身份 / tail-window reattach | 无多客户端附着问题；bili 自己也因对称证据问题把 reattach 使用率降到 0 后移除了 |
| 父链只读回退（`derivedFrom`，深度 8） | Phase 2：需要先有多会话/子会话模型 |
| nudge（gentle/emergency 文本注入） | 自动压缩已覆盖触发；模型可见文本会漂移，破坏前缀稳定 |
| tier2/tier3 嵌套摘要 | Phase 2：`summaryDepth` 字段已预留，`markCovered` 已支持递归展开 |
| CCR（按范围找回原文）/ absorb / crush | Phase 2：需要额外的模型侧工具与裁剪面 |
| 按龄失活 / gc() | bili 自己已移除（会静默丢记忆）；本项目直接不引入 |

## 5. 验收要点

- 写入：`tests/context/storage.test.ts` 覆盖「耐久追加无 `.tmp-*` 残留」「一次 append 失败后同一实例仍可继续写」「`readSnapshot().lastSeq` 来自记录而非条目数」「checkpoint 缓存失效」「`writeArchive` 失败抛 `DataCode.CompactArchiveRequired` 且无残留」「并发 append 保持调用顺序」「崩溃残行在下次追加前被截掉后仍可重放」。
- 写入顺序（I-16）：`tests/context/log.test.ts` 覆盖「同一 tick 的两次 flush 不重叠」「写失败时后一批不越过回填批」「并发 flush 与失败重试后落盘 seq 严格递增且无重复」「flush 在飞时 `replace` 拒绝执行」；`tests/context/storage.test.ts` 覆盖「并发 append 保持调用顺序」。
- 共享：`tests/context/pipeline.test.ts` 覆盖「已归档条目不投影」与 `selectFoldableEntries` 的三组参数；`tests/context/search.test.ts` 覆盖活跃摘要过滤与 `archiveFile` 解析。
- 会话隔离与排他（I-17/I-18）：`tests/context/session.test.ts` 覆盖「sessionId 不能穿出 sessions 目录」「首次装载写标记、异会话打开同一目录失败」；`tests/context/lock.test.ts` 覆盖「二次获取超时 `DataCode.ContextLockHeld`、释放后可再获取」「无 `owner.json` 时按 mtime 判定僵尸」「同机死 pid 立即接管」「释放后锁目录为空」「未 close 的会话挡住第二个会话，close 后可装载」。
- 分批摘要：`tests/context/compact-batch.test.ts` 覆盖「超上限按批调用且 `rangeOffset` 递增」「只折叠已摘要前缀、尾部 range 不被归档」「`maxPhaseRounds` 限制调用次数」「`compact_commit` 带 `postTokens`」；评测集 `partial-summaries-fold-prefix` 断言折叠前缀 40 条、摘要 1 条、尾部保留。
- 切点安全（I-15）：`tests/context/pipeline.test.ts` 的「fold candidates」组覆盖「切点落在 turn 中间整组退回」「反向切分也整组退回」「整组都在候选侧仍照常折叠」「并行调用按 callId 跨距离配对」；同文件的「projection protocol」组覆盖「严格模式下孤立 tool_result 抛 `DataCode.ContextProjectionInvalid`」。评测集 `evaluation/context/compact-cases.jsonl` 的 `protected-tool-entries-survive` 与 `preserve-recent-tokens` 两例同步改成原子性后的真实覆盖数。
- 内存：`tests/context/log.test.ts` 覆盖「appendMany 失败零副作用」「**flush 失败后失败的记录不丢、下次一并落盘**」「patchFlags 不改旧快照」；`tests/context/compact.test.ts` 覆盖「换 turn 后自动压缩重新可用」。
- 加载与修复：`tests/context/session.test.ts` 覆盖「完整装载」「归档缺失丢弃并让回原文」「compact_context 缺失丢弃」「修复只追加、重载幂等」「同一 checkpointId 重复时抛 `DataCode.ContextCheckpointMismatch`」「多次压缩后 report 报最后一次提交」「writeMeta 落盘且缺失不影响装载」。
- 阈值分带：`tests/context/compact.test.ts` 的「分带阈值」5 例覆盖低压不压、高压收益不足零副作用、高压收益达标提交、紧急带跳过门槛、两带同受 turn 上限。
- 最小压缩量：同文件「最小压缩量门槛」3 例覆盖「manual 正文不足零副作用」「manual 正文够时提交」「紧急带不受门槛约束」；评测集 `manual-refuses-tiny-range` 断言零记录零归档。
- 检索复用：`tests/context/search.test.ts` 的「检索索引复用」4 例覆盖「同 revision 复用文档对象且原地改内容不被看到」「revision 变化只新增变化文档」「`maxFoldedChars: 0` 仍保持大小写不敏感」「无 ASCII 查询跳过折叠仍能命中」。
- 紧急带截断：`tests/context/truncate.test.ts` 6 例覆盖「未进紧急带原样返回」「裁最长者且严格变短」「已含标记不重复裁」「最近消息不参与」「代理对不被切开」「预算不可算时不裁」；`tests/context/session.test.ts` 的「ContextSession.project」2 例覆盖「紧急带裁剪出站投影而日志仍是原文」「`totalTokens` 未达门限时不裁」。
