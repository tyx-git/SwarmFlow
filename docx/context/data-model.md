# 数据模型与存储

> 依赖：`README.md` 的术语表。本文档冻结 entry 结构、ID/ref 分配、JSONL 存储格式与不变量 I-1…I-19。
> 实现路径：`src/context/entry/{types,factories,ids,refs}.ts`、`src/context/storage/{types,store,jsonl}.ts`（已落地）。

## 1. 真源与派生

```
log.jsonl（唯一真源，append-only）
   │  加载/重放
   ▼
ContextLog（内存 entries + 索引 + 计数器）
   │  投影（纯函数）
   ▼
InternalMessage[] ──► provider adapter ──► wire
```

- 真源只有日志文件；`meta.json`、archive 都是日志的伴生数据，不是第二真源。
- 内存 `ContextLog` 可以从「全部日志 + meta」幂等重建；投影只读 `ContextLog`，不得修改条目。
- 压缩不重写历史：只追加 `summary`/`compact_context`/`compact_marker` 条目，以及用 `patch` 记录 `archived` 标记。

## 2. LogEntry

```ts
export type EntryType =
  | "system_prompt" | "work_start" | "work_end" | "input_received"
  | "turn_start" | "turn_end" | "user_message" | "agent_result"
  | "assistant_text" | "reasoning" | "tool_call" | "tool_result"
  | "ask_request" | "ask_resolution" | "no_reply"
  | "compact_marker" | "compact_context" | "summary" | "interruption_marker"
  | "sub_agent_start" | "sub_agent_tool_call" | "sub_agent_end"
  | "status" | "error" | "token_update";

export interface LogEntry<T extends EntryType = EntryType> {
  id: string;                    // "user-001"、"tc-007"
  type: T;
  timestamp: number;             // epoch ms
  turnIndex: number;             // 0 保留给系统提示
  roundIndex?: number;           // provider 请求轮次
  apiRole: "system" | "user" | "assistant" | "tool" | null;
  content: EntryContent[T];
  meta: EntryMeta;
  tuiVisible: boolean;
  displayKind: DisplayKind | null;
  display: string;
  archived?: boolean;            // 原始内容已由摘要覆盖
  discarded?: boolean;           // 投影时跳过（如 no_reply）
}
```

字段规则：

- `apiRole === null` 的条目只服务日志/TUI，投影时跳过。
- `roundIndex` 只出现在 provider 轮次内产生的条目（assistant_text/reasoning/tool_call/tool_result/no_reply）。
- `archived` 由压缩提交时写 `patch` 记录；原始条目仍保留在日志与 archive 中。
- `content` 为 `null` 的已归档条目在投影时跳过（对应摘要已覆盖）。

## 3. EntryType 全集

“Phase 1”表示首期实现必须支持的子集；其余类型先定义、后实现，避免后续改 schema。

| 类型 | 前缀 | apiRole | Phase 1 | 说明 |
| --- | --- | --- | --- | --- |
| system_prompt | sys | system | ✅ | 系统提示快照，turn 0 |
| work_start | ws | null |  | 工作单元开始（TUI） |
| work_end | we | null |  | 工作单元结束，带状态/耗时 |
| input_received | in | null |  | 输入接收（user/system/peer/compact），TUI 展示用 |
| turn_start | ts | null |  | turn 开始 |
| turn_end | te | null |  | turn 结束 |
| user_message | user | user | ✅ | 用户输入正文 |
| agent_result | ar | user |  | 子代理结果，投影为 user 消息 |
| assistant_text | asst | assistant | ✅ | 模型正文 |
| reasoning | rsn | assistant | ✅ | 思考内容（明文或密封 artifact） |
| tool_call | tc | assistant | ✅ | 工具调用 |
| tool_result | tr | tool | ✅ | 工具结果 |
| ask_request | askq | assistant |  | 向用户提问 |
| ask_resolution | askr | user |  | 提问的答复 |
| no_reply | nr | null |  | 模型选择不回复 |
| compact_marker | cm | null | ✅ | 活动窗口起点标记 |
| compact_context | cc | assistant | ✅ | 压缩后的上下文说明 |
| summary | sum | assistant | ✅ | 摘要条目，覆盖原始范围 |
| interruption_marker | int | null |  | 中断标记 |
| sub_agent_start | sas | null |  | 子代理开始 |
| sub_agent_tool_call | satc | null |  | 子代理工具调用（TUI） |
| sub_agent_end | sae | null |  | 子代理结束 |
| status | st | null | ✅ | 状态提示（warn/error） |
| error | err | null | ✅ | 错误条目 |
| token_update | tok | null | ✅ | usage 记账 |

## 4. content 类型

```ts
export interface EntryContentMap {
  system_prompt: { text: string };
  work_start: { workId: string };
  work_end: { workId: string; status: "completed" | "interrupted" | "error"; elapsedMs?: number };
  input_received: { text: string; inputKind: "user" | "system" | "peer" | "compact" };
  turn_start: { turnKind: "user" | "summarize" | "compact" };
  turn_end: { status: "completed" | "interrupted" | "error"; elapsedMs?: number };
  user_message: { text: string };
  agent_result: { text: string; agentId?: string };
  assistant_text: { text: string };
  reasoning: { text: string; artifact?: ThinkingArtifact; encrypted?: string };
  tool_call: { id: string; name: string; arguments: unknown; rawArguments?: string; parseError?: string };
  tool_result: {
    toolCallId: string;
    toolName: string;
    content: string;
    isError?: boolean;
    toolSummary?: string;
    contentBlocks?: ToolContentBlock[];   // 图片等多模态块
  };
  ask_request: { question: string; options?: string[] };
  ask_resolution: { answer: string };
  no_reply: { reason?: string };
  compact_marker: { markerType: "plan_advance" | "auto_compact" | "context_reset" };
  compact_context: { text: string };
  summary: {
    text: string;
    coveredEntryIds: string[];
    coveredRefs: string[];
    summaryDepth: number;                  // 1 = 覆盖原始条目；2+ = 覆盖摘要
  };
  interruption_marker: { reason: string };
  sub_agent_start: { agentId: string; task: string };
  sub_agent_tool_call: { agentId: string; toolCallId: string; toolName: string };
  sub_agent_end: { agentId: string; status: "completed" | "failed" | "killed" };
  status: { level: "info" | "warn" | "error"; message: string };
  error: { code: DataCode; message: string; cause?: unknown };
  token_update: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    contextTokens?: number;
    source: "usage" | "estimate";
  };
}

export type EntryContent<T extends EntryType> = EntryContentMap[T];
```

`ThinkingArtifact` 复用 `src/providers/thinking/types.ts` 的定义；`ToolContentBlock` 复用 `src/tools/share/types.ts` 的 `ToolContentBlock`。

## 5. meta 保留键

`meta` 为开放字典，以下键有约定语义（其余键由使用方自行命名，避免冲突使用模块前缀）：

| 键 | 类型 | 含义 |
| --- | --- | --- |
| msgRef | string | API 可见消息引用 `mNNNNN`，见 §6 |
| contextId | string | `§xxxx§`，逻辑上下文分段 |
| inputId | string | 输入事件 id |
| inputKind | string | user/system/peer/compact |
| sender | string | 输入发送者 |
| toolCallId | string | 与 tool_result 关联的调用 id |
| toolName | string | 工具名 |
| providerRoundId | string | `input-<turn>:round-<round>`，用于诊断 |
| checkpointId | string | 压缩提交 id |
| compactIndex | number | 第几次压缩（1 起） |
| workId | string | 工作单元 id |
| model | string | 产生该条目的模型名 |
| usage | object | 原始 usage 快照 |
| delivery | string | 子代理结果投递方式 |

## 6. ID 与 ref

### 6.1 entry id

- 格式：`<prefix>-<NNN>`，前缀表见 §3；序号按前缀独立递增，至少 3 位。
- 分配：`LogIdAllocator.next(type)`；计数器持久化在 `meta.json` 的 `counters.entry`。
- **永不复用**：即使 rewind 截断或 prune 删除条目，计数器只增不减；加载时把日志中见过的最大序号与 meta 计数器取 `max`。
- 后果：id 可用于日志引用，但**不得**把“序号连续”当作语义（中间可以有空洞）。

### 6.2 msgRef

- 格式：`m` + 至少 5 位数字（`m00001`）。
- 分配：条目以 `apiRole !== null` 追加时立即分配，写入 `meta.msgRef`；计数器在 `counters.ref`。
- 投影分组时，一条 assistant 消息由多个条目组成，消息级引用取该组首个条目的 `msgRef`；后续条目保留各自的 `msgRef`（诊断用）。
- 永不复用；rewind 不回收。
- Phase 1 用途：日志/诊断/摘要覆盖范围记录；Phase 2 若引入 agent 压缩工具，`compress({start,end})` 直接使用该编号。

### 6.3 contextId

- 格式：`§<4 hex>§`，碰撞重试 10 次后升为 6 hex。
- 分配时机：一次逻辑输入进入系统时分配；同一次输入产生的多条 entry 共享。
- `ContextTagStripBuffer` 负责从流式输出中剥离 `§xxxx§`（避免模型回显内部标记）。

## 7. 压缩条目的语义

### 7.1 compact_marker

- `apiRole: null`，不投影为消息。
- 活动窗口 = 最后一个 `active` 的 `compact_marker` 之后的条目。
- 一次提交只追加一个 marker；marker 由 `plan_advance`/`auto_compact`/`context_reset` 三种原因之一创建。
- 修复规则：marker 存在但缺少配对 `compact_context`/`summary` 时，加载期视为坏 checkpoint（见 compaction.md §8）。

### 7.2 summary 与 compact_context

- 一次压缩提交追加：一个 `compact_marker` + 一个 `compact_context` + N 个 `summary`。
- `summary.coveredEntryIds` 记录被覆盖的原始/摘要条目 id；`coveredRefs` 记录对应 msgRef 区间（便于展示）。
- 覆盖是传递的：若 summary 覆盖了另一个 summary，则被覆盖摘要覆盖的条目同样不再投影（window 负责展开）。
- 投影顺序：`compact_context` 先出现（说明“以下为摘要”），随后按 `summary` 追加顺序投影，最后接 active window 的条目。

### 7.3 覆盖计算（window）

```
covered = ∅
for summary in 追加顺序:
    if summary 未被更晚的 summary 覆盖:
        投影 summary
        covered ∪= summary.coveredEntryIds
跳过 covered 中的原始条目
窗口起点 = 最后一个 live compact_marker 的位置 + 1
```

结果必须与日志可重算一致（I-8）。

### 7.4 一次提交覆盖哪些条目

压缩可以分批调用摘要（`summaryCallChars`），因此一次提交覆盖的**不是全部候选**，而是「已经拿到合格摘要的连续前缀」：

- 前缀原则：一旦某个 range 没有摘要，它和它之后的 range 都不折叠，原样留在窗口里可见（下一轮再压）。
- 归档、`archived` patch、summary、`coveredEntryIds`、checkpoint 的覆盖集合完全一致，都只含这段前缀。
- 因此「部分摘要」不再是失败：失败只发生在连一条合格摘要都没有时（`DataCode.CompactNoReduction`）。

## 8. JSONL 存储

### 8.1 文件布局

```
~/.sf/sessions/<session-id>/
  log.jsonl                  # append-only 记录流
  meta.json                  # 计数器/最后 seq/最后 checkpoint（诊断缓存，缺失可重建）
  session.json               # 目录归属标记 {version,sessionId,createdAt}（I-17）
  .lock/owner.json           # 目录锁持有者 {version,pid,host,sessionId,acquiredAt}（I-18），释放后整个 .lock 目录被删除
  archive/
    <checkpointId>.jsonl     # 压缩前完整条目
    <checkpointId>.meta.json # 归档索引（条目 id → 行号、范围、摘要）
  artifacts/                 # 工具产物（bash 溢出等，另见 tools 文档）
```

### 8.2 记录 schema

每行一个 JSON 对象，`v` 为 schema 版本（当前 1），`seq` 单调递增：

```jsonc
// 追加/更新条目（upsert 同一 id 视为更新）
{"v":1,"seq":101,"op":"upsert","ts":1795946251771,"entry":{ /* LogEntry */ }}

// 标记归档/丢弃等布尔位，避免整条重写
{"v":1,"seq":102,"op":"patch","ids":["user-003","tc-004"],"flags":{"archived":true,"discarded":false}}

// rewind：逻辑截断，不删除历史行
{"v":1,"seq":103,"op":"truncate","fromEntryId":"user-010"}

// 压缩提交（唯一提交点）
{"v":1,"seq":104,"op":"checkpoint","checkpoint":{
  "checkpointId":"cp-001","archiveFile":"archive/cp-001.jsonl",
  "archiveIndexFile":"archive/cp-001.meta.json","compactIndex":1,
  "scenario":"auto","markerId":"cm-001","contextId":"cc-001"
}}
```

规则：

- upsert 的 `entry` 使用 camelCase（与 TS 一致）；字段顺序无关。
- 同一 id 多次 upsert：后者覆盖前者；`patch` 可先于/后于 upsert，按 seq 顺序应用。
- 未知 `op` 或未知 `v`：忽略该行并记一条 `status` 级告警，不中断加载。
- 最后一行不完整（无换行/JSON 截断）：丢弃该行并记录告警（崩溃恢复）。
- `truncate` 之后的行仍保留在文件中，加载时以最后一条 truncate 为准（日志是审计记录）。

### 8.3 meta.json

```jsonc
{
  "version": 1,
  "sessionId": "20261130-120000-abc123",
  "lastSeq": 104,
  "lastCheckpointId": "cp-001",
  "counters": { "entry": { "user": 10, "tc": 7 }, "ref": 42 },
  "createdAt": 1795940000000,
  "updatedAt": 1795946251771
}
```

写入规则：temp → `fsync` → rename；`meta.json` 是**诊断缓存**，损坏或缺失都不影响恢复（seq 与计数器从 `log.jsonl` 重放重建），因此 `readMeta()` 任何异常都返回 `null`。

### 8.4 写入顺序

1. 追加日志行（append + `fsync`；崩溃时容忍最后一行不完整）。
2. 更新内存索引与计数器。
3. 定期/提交后写 `meta.json`（走同一套 temp + fsync + rename）。

压缩提交的顺序见 compaction.md §6：archive 先落盘，checkpoint 行最后追加。写入机制的完整取舍（重试退避、写链不中毒、为什么不 debounce/不溢写）见 [durability.md](./durability.md) §1。

## 9. 不变量

| 编号 | 不变量 | 违反后果 | 测试策略 |
| --- | --- | --- | --- |
| I-1 | entry id 唯一且永不复用 | 日志引用错乱、恢复覆盖 | 分配器单测：rewind 后继续分配不与历史重复 |
| I-2 | msgRef 稳定且永不复用 | 摘要范围指向错误消息 | 分配器单测 + 重载后 ref 集合不变 |
| I-3 | 日志只追加；rewind 只写 truncate 记录 | 丢失审计、并发写坏文件 | 重放测试：truncate 前后投影一致 |
| I-4 | 折叠不物理删除条目 | 无法恢复/审计 | 压缩后原始条目仍在 archive 与日志 |
| I-5 | checkpoint 是唯一提交点；提交前失败零副作用 | 半压缩状态不可恢复 | 注入失败点（api.md 错误码）逐一测试；`commitCompaction` 写失败后内存与磁盘都不含本次折叠 |
| I-6 | 计数器可幂等恢复 | id 重复/跳号 | 加载两次结果一致；meta 丢失时从日志重建 |
| I-7 | 同一 turn 内系统提示快照唯一且稳定 | 前缀缓存失效 | 投影测试：同 turn 多次投影字节一致 |
| I-8 | 摘要覆盖范围可由日志重算 | 窗口错乱、消息丢失 | 重算覆盖集合与记录值比较 |
| I-9 | archive 缺失的 checkpoint 失效并从原始日志重建 | 投影引用了不存在的摘要 | 删除 archive 后加载，回退到未压缩投影 |
| I-10 | 重复加载/重复投影幂等 | 恢复后行为漂移 | 同一日志加载两次，投影深比较 |
| I-11 | 写入要么完整落盘、要么零痕迹 | 半截记录让重放错乱 | 注入失败：`appendMany` 抛错后内存与 `pending` 都不含该批；`.tmp-*` 无残留 |
| I-12 | 一次写失败不毒化后续写 | 一次瞬时占用就让会话再也写不进日志 | 同一实例第一次 append 失败后第二次成功（`tests/context/storage.test.ts`） |
| I-13 | 「可见/可折叠/可检索」各只有一个定义 | 三处判定漂移，压缩后投影与检索互相打脸 | 投影只消费 `buildActiveContextView().visible`；候选只来自 `selectFoldableEntries` |
| I-14 | 修复只追加，且重载幂等 | 每次启动都重复打 patch，或把可用 checkpoint 误杀 | 坏 checkpoint 丢弃后立刻重载，`discarded` 为空且条目状态不变 |
| I-15 | 折叠切点不切开一个 turn | 窗口里留下孤儿 `tool_result`，provider 直接 400 | `selectFoldableEntries` 对切分 turn 整组退回；严格投影对双向孤儿抛 `DataCode.ContextProjectionInvalid` |
| I-16 | 写入顺序 == seq 顺序（含失败重试） | 文件里 seq 倒序或重复，`truncate`/`patch` 重放错位，重复 checkpoint 让装载报 `DataCode.ContextCheckpointMismatch` | 同一 tick 的两次 flush 不重叠；失败批次回填后仍先于后续批次；并发 flush 落盘 seq 严格递增且无重复 |
| I-17 | 一个目录只属于一个 session | 两个会话把历史混进同一份日志，摘要覆盖跨会话内容 | `session.json` 首装载写入；异 id 打开同一目录抛 `DataCode.ContextSessionMismatch`（不做合并猜测） |
| I-18 | 一个目录同一时刻只有一个装载进程 | 两个进程各自 flush，互相覆盖/交错写坏 `log.jsonl` | `DirectoryLock`：`mkdir(.lock)` 原子获取、心跳续租、同 host 死 pid 立即接管；超时抛 `DataCode.ContextLockHeld` |
| I-19 | 一次压缩提交的产物、归档标记与 checkpoint 在同一个 append 批里，checkpoint 是批内最后一条 | 提交点写失败却已留下 summary/marker，装载时被当成已生效；下次压缩覆盖同名归档，校验失败后两次折叠一起被撤销 | `log.commitCompaction()` 单批写入、落盘成功后才改内存；装载期 `findOrphanFolds()` 把无提交点的折叠整组丢弃（reason `checkpoint_missing`） |

## 10. 示例

```jsonc
{"v":1,"seq":1,"op":"upsert","ts":1795940000000,"entry":{"id":"sys-001","type":"system_prompt","timestamp":1795940000000,"turnIndex":0,"apiRole":"system","content":{"text":"You are SwarmFlow..."},"meta":{},"tuiVisible":false,"displayKind":null,"display":""}}
{"v":1,"seq":2,"op":"upsert","ts":1795940000100,"entry":{"id":"user-001","type":"user_message","timestamp":1795940000100,"turnIndex":1,"apiRole":"user","content":{"text":"修复构建"},"meta":{"msgRef":"m00001","contextId":"§a1b2§"},"tuiVisible":true,"displayKind":"user","display":"修复构建"}}
{"v":1,"seq":3,"op":"upsert","ts":1795940000200,"entry":{"id":"tc-001","type":"tool_call","timestamp":1795940000200,"turnIndex":1,"roundIndex":1,"apiRole":"assistant","content":{"id":"call_1","name":"read_file","arguments":{"path":"src/cli.ts"}},"meta":{"msgRef":"m00002","toolCallId":"call_1","providerRoundId":"input-1:round-1"},"tuiVisible":true,"displayKind":"tool","display":"read_file"}}
{"v":1,"seq":4,"op":"upsert","ts":1795940000300,"entry":{"id":"tr-001","type":"tool_result","timestamp":1795940000300,"turnIndex":1,"roundIndex":1,"apiRole":"tool","content":{"toolCallId":"call_1","toolName":"read_file","content":"..."},"meta":{"msgRef":"m00003","toolCallId":"call_1"},"tuiVisible":true,"displayKind":"tool","display":"read_file"}}
```

## 11. 与参考实现的差异

- 参考实现把 `input_received` / `turn_start` 等 UI 事件也写进日志；本设计保留但标 Phase 2，Phase 1 日志只写 API 相关条目 + status/error/token_update。
- 参考实现的 `context-tags.ts` 把 `§id§` 注入 assistant 消息并流式剥离；本设计保留 contextId 分配，但注入策略在 pipeline.md 定义为“仅诊断，不注入系统提示”。
- 参考实现用 snake_case 落盘（`entryToSnake`）；本设计统一 camelCase，减少编解码层。

## 12. 检索文档模型（search_context）

`search_context` 不引入新的持久索引；它把两类数据投影成 `SearchDocument` 后做线性扫描：

| 来源 | id | kind | text | 附加字段 |
| --- | --- | --- | --- | --- |
| 压缩块 summary | summary 的 entry id | `summary` | `meta.topic`（有则前置）+ summary 正文 | `blockId`（= 所属 checkpointId）、`turnIndex`、`timestamp` |
| 会话条目（含已归档） | entry id | `entry` | 条目正文 `content.text` | `turnIndex`、`timestamp`、`archiveFile`（仅归档条目） |

约束：

- summary 只收**活跃**的：已被更晚 summary 覆盖的旧摘要不进索引，否则同一条需求会重复占满 topK，把承载它的原始条目挤下去。
- `compact_context` **不进索引**：它是每次提交都写一条的固定引言（外加 continuation），本身不承载独有信息；
  进索引后每次压缩都会多出几份几乎相同的文档，靠新鲜度挤占 topK。折叠过的正文由 summary 与归档条目代表。
- summary 的 `meta.topic` 是模型给的一句话标签，只在检索里当关键词前置，不改动正文（正文必须逐字节稳定）；
  同一摘要被多次检索会得到同样的文本，因此不影响缓存稳定性。
- entry 收全部有正文的条目（`apiRole !== null` 且 `content.text` 非空），包括仍在活动窗口里的——检索是只读的补充手段，重复命中不会污染上下文，漏召回才会。
- `archiveFile` 不来自条目本身（原始条目没有 checkpointId）：用 summary 的 `coveredEntryIds` 反推「条目 → checkpointId」，再经 checkpoint 记录的 `archiveFile` 解析；给出 `archiveDir` 时拼成绝对路径。
- 投影时不改写正文；摘录生成见 `buildExcerpt`（折叠空白、以首个命中为中点取窗口）。
- Phase 1 不写索引文件；provider 按需读取归档，文档数由调用方 `limit` 约束。
- 文档对象按「条目对象身份 + 活跃性 + checkpoint 集合」复用（`SearchDocumentCache`）：同一 `revision` 下第二次检索不重组；原地修改条目内容不算变化，`revision` 变一次才重读。
- 大小写折叠按需发生：查询里没有 ASCII 字母时整轮跳过（CJK 无大小写），文档里没有大写字母时直接用原文——省掉的是整份语料的小写副本，这是 6 万条规模下检索峰值的主因。
- provider 未注入时工具返回 `DataCode.SearchContextUnavailable`，而不是空结果。
- 投影层可以裁剪**出站**文本（紧急带截断超长 `tool_result`），但这不改变真源：
  `log.jsonl` 与 `archive/<cp>.jsonl` 里始终是原文，检索取回的也是原文。裁剪是每次投影
  重新计算的纯函数结果，不落盘、不累积（标记幂等）。
