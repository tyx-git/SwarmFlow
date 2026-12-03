# SwarmFlow Context 设计（重构版）

> 状态：Phase 1 已落地（`src/context/` 20+ 文件、76 例测试全绿）；本文档与实现同步维护，接口变更须同 PR 更新。
> 上游参考：`external/billion-context`（设计思想）、`F:\Project\Rust\SwarmFlow`（参考实现现状）。
> 分工：`docx/cache/arch.md` 记录参考实现现状；本文档是重构目标；`docx/settings/settings.md` 描述配置加载。

## 1. 目标

定义上下文（context）子系统的完整设计，使它能够支撑一条长期运行的 agent 会话：

1. 以 append-only 日志作为唯一真源，实时对话与恢复/重放使用同一套投影逻辑。
2. 在上下文接近模型窗口时自动压缩（或手动 `/compact`），压缩结果以摘要条目落地，原始内容始终可恢复。
3. 投影出的消息序列在压缩前后保持前缀稳定，尽量命中上游提示缓存。
4. 每个模块有明确接口、失败模式与并发/事务规则，可以直接据此实现。

## 2. 文档地图

| 文档 | 内容 |
| --- | --- |
| [data-model.md](./data-model.md) | 数据结构、ID/ref 分配、JSONL 存储 schema、不变量 I-1…I-18 |
| [pipeline.md](./pipeline.md) | 活动窗口、条目分组、四协议投影、缓存稳定性 C-1…C-5 |
| [compaction.md](./compaction.md) | 预算与阈值、compact 状态机、提交/回滚、恢复与修复 |
| [durability.md](./durability.md) | 写入（原子耐久/重试/写链）、共享（唯一定义/子会话）、内存（深拷贝/有界/无 gc）三轴与 bili 取舍 |
| [api.md](./api.md) | 模块接口签名、事件、错误码总表、命令面、会话装配、实现顺序 |

## 3. 术语

| 术语 | 含义 |
| --- | --- |
| entry | 日志条目，`LogEntry` 的实例，带类型化 `content` 与 `meta` |
| entry id | 条目标识，`<prefix>-<NNN>`，如 `user-001`、`tc-007`；永不复用 |
| msgRef | API 可见消息的稳定引用，`mNNNNN`；一经分配不再改变，跨压缩保留 |
| turn / round | turn = 一次用户输入驱动的完整工作单元；round = 一个 provider 请求/响应轮次 |
| active window | 最后一个 live `compact_marker` 之后的条目集合；更早内容由摘要覆盖 |
| summary | 压缩产生的摘要 entry，记录覆盖了哪些 msgRef/entry，并作为一条 assistant 可见消息投影 |
| compact_context | 压缩后插入的上下文说明条目（“以下是此前对话摘要”），与 summary 配对 |
| checkpoint | 一次压缩提交的原子标记；日志中唯一一次写入即提交点 |
| archive | 压缩前原始条目的归档文件，用于恢复与审计 |
| contextId | 逻辑上下文分段标识，格式 `§<4–6 hex>§`，用于把连续输入归组 |

## 4. 设计依据：从 billion-context 借什么、不借什么

billion-context 是一个代理/插件形态的上下文压缩内核，核心事实（已核对源码）：

- `CompressionCore` 是纯函数式内核：`processTurn(input)`、`applyCompression(input)`、`decompress(blockId,state)`、`search(query,state)`、`status(state,tokenCount,config)`。
- 数据模型：`CoreMessage`（稳定 id、role、contentType）、`CompressionBlock`（tier、summary、covered ids、active 标记、startRef/endRef）。
- 折叠 = `active:false` 标记，不物理删除；摘要是一条消息，投影时覆盖原始消息；`compact_marker` 划活动窗口。
- 消息 id 永不复用；摘要长度有硬上限（默认 20000 字符），单条超限会让整个压缩调用失败，因此大范围要拆成多个小范围、批量提交。
- 触发面有 nudge（主动压缩提示，gentle/emergency 两种语气）、预检兜底、tier2/tier3 嵌套摘要。
- 有两种宿主模式：插件模式由 agent 自己调用 compress；代理模式由代理执行、摘要作为 `acp_summary` 用户消息，以保持单 system 与前缀缓存稳定。
- 不变量：thinking 通道逐字节不动、工具 arguments 逐字节不变、用户消息不被改写、ephemeral 尾部不进缓存断点。
- 存储是单一 SQLite + kstate JSON 双真源，服务于多客户端/egress 平面。

本项目是自带 session 的 CLI/agent，不服务第三方客户端。因此：

| 决策 | 采用 | 理由 |
| --- | --- | --- |
| D-1 压缩驱动 | 自动压缩 + `/compact`；agent 侧只提供只读 `search_context`（检索压缩历史），不引入 compress/decompress/acp_status | 自动压缩降低模型可见协议负担；`search_context` 补回被折叠的细节，且无写入副作用 |
| D-2 真源 | append-only JSONL 日志 + checkpoint；投影为纯函数 | 单进程单写者，无需 SQLite/多客户端并发；文本可直接排查 |
| D-3 折叠语义 | 照搬：`summary`/`compact_context` 覆盖 + `compact_marker` 划窗 + archive；不物理删除 | 恢复、审计、重放都依赖原始条目 |
| D-4 ID | entry id 与 msgRef 分离，均单调、永不复用 | entry id 服务日志索引，msgRef 服务模型可见引用与压缩范围 |
| D-5 缓存 | 系统提示快照 + 稳定顺序 + 摘要条目插入 + ephemeral 尾部不进断点 | 与参考实现一致，减少压缩造成的缓存失效 |
| D-6 存储 | JSONL（每 session 一个 `log.jsonl`）、`archive/`、`meta.json` | 简单、可恢复、可手工修复；不承担多客户端 |
| D-7 nudge | 不做模型可见 nudge；状态只经 `/context` 与内部事件输出 | 自动压缩已覆盖触发；避免模型可见文本漂移 |
| D-8 恢复 | 加载时校验 checkpoint，坏 checkpoint 丢弃并从原始日志重建 | 日志是唯一真源，恢复优先于“修复到可用” |
| D-9 写入耐久 | temp → fsync → rename；瞬态错误退避重试；写链失败不中毒 | 掉电留下全零/半截文件比写失败更难排查；细节见 durability.md |
| D-10 唯一定义 | 可投影 / 可折叠 / 可检索各只有一处实现 | 三处判定漂移会让「压缩了却仍投影」「检索不到刚折叠的」同时发生 |
| D-11 内存有界 | 不按龄失活、不做 gc；计数只用标量，不随会话增长 | bili 的按龄失活曾静默丢记忆并已移除；本项目无对应风险面 |

Phase 2 再评估：compress/decompress 工具、nudge 注入、tier2/tier3 嵌套摘要、CCR 范围恢复、多客户端存储。

## 5. 非目标

- 不做 TUI 渲染细节（只约定 `tuiVisible`/`displayKind`/`display` 字段语义）。
- 不做 provider 适配器实现（只约定投影输出与适配器边界）。
- 不做 rewind/fork 的完整交互（compaction.md 记录接口预留）。
- 不做向模型注入 nudge 文本。
- 不做多进程共享同一会话的**并发读写**：跨进程只保证「同一目录同一时刻只有一个装载者」（目录锁 + 归属标记，见 durability.md §2）；不引实例注册表、lane 分区，也不做父链回退（§4）。

## 6. 分层与依赖方向

```
entry（类型/工厂/分配器）
  └─ log（内存索引 + 持久化钩子）
       └─ window（活动窗口 + 覆盖计算 + 可折叠候选）
            └─ projection（log → InternalMessage[]）
                 └─ provider adapters（InternalMessage → wire）
manager（预算/阈值）              compact（摘要/checkpoint/archive）
                 └─ storage（JSONL/archive/meta）
storage 的跨进程排他：lock（目录锁）+ session.json（归属）
session（装配 + 加锁 + 加载校验 + 检索注入 + 用量记账 + 报告）
```

依赖只允许向右下；`entry` 不依赖任何上层；`storage` 不感知消息语义，只负责记录读写；`session` 是唯一把各层接起来的地方。

## 7. 阅读顺序

1. data-model.md（先看 I-1…I-18）
2. pipeline.md（再看 C-1…C-5）
3. compaction.md（最后看状态机与错误码）
4. durability.md（写入/共享/内存三条工程轴与 bili 取舍）
5. api.md（实现时逐节对照签名）

## 8. 验收清单（文档层面）

- [ ] 每条不变量有编号、定义、违反后果与测试策略。
- [ ] 每个 API 有签名、语义、错误码、并发/事务约束。
- [ ] 每条错误码有触发条件与恢复动作。
- [ ] 所有引用路径在仓库中存在，计划新增的明确标注。
- [ ] 与 `docx/cache/arch.md`、`docx/settings/settings.md` 无口径冲突。
