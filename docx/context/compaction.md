# 压缩（Compaction）

> 目标：在上下文接近模型窗口时，把较早的消息折叠成摘要，同时保证可恢复、可审计、提交原子。
> 本文档定义预算、触发、compact 阶段、提交协议、恢复与错误码。实现路径：`src/context/{manager,window,log}.ts`、`src/context/compact/{types,threshold,flow}.ts`、`src/context/storage/{types,store,jsonl}.ts`。

## 1. 预算

### 1.1 输入

| 来源 | 字段 | 说明 |
| --- | --- | --- |
| 模型配置 | `context_length` | 模型窗口（token） |
| 模型配置 | `max_output_tokens` | 单次输出上限 |
| settings | `context_budget_percent` | 1–100，默认 100 |
| settings | `context_budget_mode` | `effective`（默认）或 `full` |

`src/settings/base.ts:26` 已有 `context_budget_percent?` 字段；`src/settings/io.ts:85-90` 已校验 override 为数字。

### 1.2 计算

```ts
effectiveContextLength = round(context_length * context_budget_percent / 100)
budget = full ? effectiveContextLength
              : effectiveContextLength - max_output_tokens
```

- `budget <= 0` 或 `context_length` 缺失：抛 `DataCode.ContextBudgetInvalid`，调用方不得发起请求。
- 预算来源优先级：模型配置 > 全局 settings > 默认（100%）。
- `full` 模式用于“窗口包含输出”的模型；默认 `effective` 预留输出空间。

### 1.3 阈值（两极分带，移植自 billion-context）

billion-context 不设单一触发线，而是按「用量 / 预算」分三段（`kernel/src/config.ts` 的
`nudge.maxContextLimitPct = 0.75`、`emergencyThresholdPct = 0.95`，`compress.ts` 的 `decideNudge`）：

| 分带 | 条件 | 行为 |
| --- | --- | --- |
| 低压带 low | `usage < 75%` | 不压缩 |
| 高压带 pressure | `75% ≤ usage < 95%` | 压缩，但要求**最小收益**：回收量 ≥ `max(5000, 1% × budget)` 才提交 |
| 紧急带 emergency | `usage ≥ 95%` | 压缩，不看收益门槛 |

| 阈值 | 常量 | 值 | 作用 |
| --- | --- | --- | --- |
| 高压带起点 | `COMPACT_PRESSURE_PCT` | `0.75` | 低于此值不压 |
| 紧急带起点 | `COMPACT_EMERGENCY_PCT` | `0.95` | 高于此值跳过收益门槛 |
| 最小收益比例 | `COMPACT_MIN_PRESSURE_BENEFIT_RATIO` | `0.01` | 高压带的回收下限（占 budget） |
| 最小收益下限 | `COMPACT_MIN_PRESSURE_BENEFIT_CAP_TOKENS` | `5000` | 高压带回收下限的绝对兜底 |
| 压缩后工作预算 | `COMPACT_WORKSPACE_FLOOR_PCT` | `0.4` | 摘要过长时拒绝提交 |
| 单批摘要正文上限 | `COMPACT_SUMMARY_CALL_CHARS` | `60000` | 超过就分批调用摘要 |
| 单次压缩最多几轮摘要 | `COMPACT_MAX_PHASE_ROUNDS` | `10` | 防止模型反复失败时空转 |
| manual 最小压缩量 | `COMPACT_MIN_RANGE_CHARS` | `5000` | 候选正文太少就不值得调摘要（只对 manual） |
| 硬上限（预检兜底） | — | `usage >= 100%` | 不再发请求，直接压缩或报错 |

`minContextLimitPct = 0.45`（bili 的低压带起点）在本项目没有对应的自动压缩语义，只在 dump 报告里作为提示，未引入。

为什么需要收益门槛：`triggerPct` 单极阈值下，「刚到线、候选正文很小」的一次压缩会成功提交但几乎不减少占用，
下一轮又因同样的用量触发，形成零收益循环（bili #198：「A sub-threshold rewrite resets the nudge baselines on
success, re-arming the still-hot band next turn — a zero-yield loop」）。紧急带不做此判断：快爆时回收一点是一点。

阈值定义为 `DEFAULT_THRESHOLDS`：数值放 `src/env.ts` 的 `COMPACT_*` 常量，`src/context/compact/threshold.ts` 的
`resolveThresholds` 校验（含**单调性 `pressurePct <= emergencyPct`**，写反会让紧急带永不触发或提前触发）；
运行时可被 settings 覆盖但不暴露给模型。

## 2. 触发点

| 场景 | 触发条件 | 说明 |
| --- | --- | --- |
| before_turn | 新 turn 开始前落在高压带或紧急带 | 压缩后再构建请求 |
| mid_turn | 工具轮次结束时落在高压带或紧急带 | 与参考实现一致，避免工具循环内爆窗 |
| manual | 用户执行 `/compact` | 忽略分带与收益门槛，但遵守最小压缩量（`COMPACT_MIN_RANGE_CHARS`）与工作预算下限 |
| auto | 自动压缩 | 每 turn 最多 `COMPACT_MAX_AUTO_PER_TURN = 3` 次，超过后返回 `skipped(turn_limit)` |
| 子会话 | — | 子会话 `canAutoCompact = false`，预算独立；父会话压缩不影响子会话 |

turn 上限在**两个带都保留**：它是「压缩是否真的在起作用」的安全阀而不是节拍——已达到上限却仍停在
紧急带，说明压缩救不回来，再试也不会更好；而 `token_update` 可能陈旧不变，无上限会同一 turn 无限提交。

## 3. compact 阶段

### 3.1 请求构造

1. 取活动窗口内可压缩范围：`selectFoldableEntries`（唯一判定，见 api.md §5）排除 protected 条目、最近 N 条/最近 X token，
   最后把切点对齐到 **turn 组边界**（见 §3.2 的最后两条）。
2. 按 `RANGE_MAX_ENTRIES = 40` 把候选切成多个 range，每个 range 带 `text`（`renderEntry` 拼接）与 `tokenEstimate`。
3. **分批摘要**：把 ranges 按正文上限 `SUMMARY_CALL_CHARS = 60000` 切成多批，逐批调用
   `summarize({ rangeOffset, ranges, turnIndex, maxSummaryChars })`（`rangeOffset` 是本批第一个 range 的序号，
   回填时用 `rangeOffset + SummarizeRange.rangeIndex` 对回原 range），最多 `MAX_PHASE_ROUNDS = 10` 轮。
   单组摘要长度必须落在 `MIN_SUMMARY_CHARS = 50` … `MAX_SUMMARY_CHARS = 20000`
   （字符，按词切会是 token；下限对齐 billion-context 的 `compress.minSummaryLength`）。
   一次请求塞进整个候选历史，既会被上游按输出上限截断，也会让模型在长输入里丢掉细节。
4. **只折叠已摘要的前缀**：从第一个 range 起，连续拿到合格摘要的那段才折叠；一旦出现空洞就停在空洞之前，
   后面的 range 原样留在窗口里（下一轮再压）。某批摘要调用抛错时同理——已经拿到的摘要仍然可以折叠。
   连一条合格摘要都没有（含摘要长度不在上下限之内）才 `DataCode.CompactNoReduction`。
   没有下限时「一个字符的摘要」也算压缩完成，折叠掉几千 token 只换回一行字，等于静默丢内容。
5. 高压带的收益门槛：`被折叠 range 的 token 合计 − 摘要与 compact_context token 合计 < max(5000, 1% × budget)` → `skipped(low_benefit)`，
   不写归档、不写 checkpoint，状态完全不变。紧急带跳过此步。调用摘要之前还有一次上限预判：
   候选总量本身就不足门槛时直接跳过，不浪费一次模型请求。
6. 汇总摘要 token 超过 `budget × (1 − workspaceFloorPct)` 时 `DataCode.CompactWorkspaceLow`。

> 提交时的三个产物：`compact_marker`（划窗口）、`compact_context`（固定引言 + continuation）、N 条 `summary`。
> 归档、`archived` patch、summary 的 `coveredEntryIds` 与 checkpoint 的覆盖集合都只含**被折叠的前缀**；
> 留在窗口里的 range 既不入归档也不打 archived（否则它们会从投影里消失）。
> continuation 会与引言一起写进 `compact_context`，因此真实占用活动窗口、也真实出现在模型可见的历史里；
> 摘要的 `topic`（模型给的一句话标签）写进 summary 的 `meta.topic`，只服务检索排序，不进正文（正文须逐字节稳定）。

### 3.2 保护规则

- `protectedTools`：工具名在列表中的 `tool_call`/`tool_result` 不压缩。
- 最近 `preserveRecentMessages` 条 / `preserveRecentTokens` token 不压缩；当前 turn 不压缩。
- 系统提示条目永不压缩。
- thinking 密封块在摘要阶段不可改写；摘要只能引用其明文摘要（若存在）或标注省略。
- **turn 原子性**：一个 turn 由「reasoning run + 紧随的 assistant 文本/工具调用 burst + 按 `callId` 配对的全部结果」
  组成（`computeTurnGroups`，对照 billion-context `kernel/src/turn-integrity.ts`）。配对按 `callId` 跨距离解析，
  因此并行调用即使结果交错也归同组。切点落在组中间时，**已入选的那一半退回窗口**，整组留在可见侧。
  为什么不反向把另一半拉进来：拉进来会把最近保留区（甚至进行中的当前 turn）一并折进历史，而那是调用方明确要求保留的；
  两侧代价不对称，少压一点总是安全的。已被 block 覆盖的成员不参与裁决（它们本就不在窗口里）。
- 反向切分同样被禁止：调用折叠、结果留下会让 OpenAI wire 收到「call 已消失的 result」直接 400。
  `projectToApiMessages({ enforceToolCallProtocol: true })` 对孤儿 `tool_result` **双向**报 `DataCode.ContextProjectionInvalid`
  （既检查「call 缺 result」，也检查「result 缺 call」），这是切点安全的最后一道断言。
- 摘要正文完全由模型决定，代码只校验长度区间（`MIN_SUMMARY_CHARS`…`MAX_SUMMARY_CHARS`）；
  没有 verbatim 片段配额的强制约束——按 billion-context 的经验，硬性截断摘要里的原话
  会让模型为了「凑长度」写空话，收益是负的。

### 3.3 continuation 校验

压缩完成后模型返回 continuation（后续工作说明），校验：

- 长度：`MIN_CONTINUATION_CHARS = 200` ≤ len ≤ `MAX_CONTINUATION_CHARS = 16000`；
- 不得是空串 / `<NO_REPLY>` / 控制标记（`COMPACT_CONTROL_MARKERS`）；
- 不含未闭合的代码围栏或工具调用语法（避免把 continuation 当工具调用执行）；
- 失败：`DataCode.CompactContinuationInvalid`，不提交，保留原状态。

### 3.4 紧急带兜底（投影层截断）

摘要是唯一「有语义」的缩减手段，但它可能失败：模型报错、摘要不合格、请求超时。紧急带
（`totalTokens >= emergencyPct * budget`）必须有第二条路，否则一次摘要失败就等于放任请求超窗。
移植 billion-context 的 `kernel/src/truncate-tools.ts`：

- **位置**：出站投影层（`ContextSession.project()`，`src/context/projection/truncate.ts`），
  不改日志、不改归档。原文仍在 `log.jsonl` 与 `archive/<cp>.jsonl` 里，`search_context`
  照样能取回全文。
- **门限**：`totalTokens < emergencyPct * budget` 时原样返回。`totalTokens` 缺省取最近一次
  `token_update`，没有 usage 时退回投影自身的估算。
- **候选**：最近 `protectRecentMessages = 3` 条之外的 `tool_result`，且单条
  `countText(content) >= minOutputTokens = 1000`、文本里不含标记（幂等：重复投影不会叠加）。
  候选按 token 降序处理。
- **裁法**：保留前 `keepPrefixChars = 2000` 与后 `keepSuffixChars = 2000` 字符，中间插入
  `\n\n...[truncated for context space] — original ~N tokens]...\n\n`，一直裁到用量回到
  `emergencyPct * budget * 0.9` 以下或候选耗尽。
- **硬约束**：替换串必须**严格短于**原文，否则跳过——省下的 token 抵不过标记本身，
  还会改写 prefix-cache 的字节白烧钱；`maxKeep = 正文长度 - 标记长度 - 4 < 64` 时同样跳过。
- **代理对安全**：截断点落在 UTF-16 代理对中间会产生孤立代理，`JSON.stringify` 转义成
  `\ud83e` 之后，严格的 UTF-8 网关会抛 `UnicodeEncodeError` 且这条会话永久不可用
  （billion-context#816）。因此前缀裁剪后若末位是高代理就退一位，后缀窗口两端各自吸附。
- **顺序**：先压缩（有语义）→ 再截断（兜底）；截断之后仍然超预算是模型侧的问题，交给上游 413。

## 4. 摘要格式

摘要正文完全由模型撰写，运行时**只校验长度区间**，不规定内部结构。建议格式：

```markdown
[Compressed conversation section]
<2–6 句摘要：目标、决定、结论、未决事项>
```

需要强调的几点：

- 代码只生成 `compact_context` 的固定引言（`[Compressed conversation section]\nEarlier turns
  were compressed into N summary message(s)...` + continuation），摘要正文一个字都不改写。
- 模型返回的 `topic`（可选，20 字以内，`normalizeTopic` 折叠空白后截到 120 字符）落到
  summary 的 `meta.topic`，检索时前置为关键词，**不进正文**。
- 摘要正文必须逐字节稳定（C-2）：同一段历史重复出现在不同请求里必须产生同一份文本，
  因此 topic 之类的元数据一律放 `meta`，不拼进 `text`。
- `coveredEntryIds` 去重、按日志顺序；`coveredRefs` 记录首尾 `m` 编号。
- 单条摘要超过 `MAX_SUMMARY_CHARS`：拆成多个摘要条目（同一 `compactIndex`），不允许截断正文。
- 摘要不得包含未转义的 `§xxxx§` 标记；写入前剥离。

## 5. 提交协议（关键）

```text
1. 计算候选与 ranges；按 summaryCallChars 分批调用 summarize 生成 summaries + continuation
2. 校验：continuation 合法；摘要长度在区间内；压缩后剩余预算 >= 40%（高压带还要求回收量达标）
3. 写 archive：archive/<checkpointId>.jsonl（temp + rename + fsync）与 index
4. commitCompaction：upsert(marker/context/summary) + patch(archived) + checkpoint
   拼成同一个 store.append 批
5. 落盘成功后改内存                                   ← 唯一提交点
```

失败边界（按实现）：

- 第 1–2 步失败：丢弃结果，日志不变，返回 `failed`。
- 第 3 步失败：`DataCode.CompactArchiveRequired`，不追加任何日志记录。
- 第 4 步失败：整批都没写进去，内存与待写队列保持提交前的样子；归档文件留成无提交点的孤儿，下次提交复用同名文件覆盖它。

**提交点 = 那次 append 成功。原子性由「同批写入」保证，不靠后续步骤补。** 分成「先写产物、再单独写 checkpoint」会留下「摘要进了日志、提交点没进」的半截折叠（I-19）。

归档保留：archive 文件在会话存活期不得清理到不可读；`search_context` 依赖 summary 正文与归档原始条目可检索（见 data-model §12）。

## 6. 错误码

| 错误码 | 触发 | 恢复 |
| --- | --- | --- |
| DataCode.ContextBudgetInvalid | 预算 ≤ 0 或窗口缺失 | 修正 settings/model 配置 |
| DataCode.CompactContinuationInvalid | continuation 长度/内容不合法 | 重试压缩或降低贪心范围 |
| DataCode.CompactNoReduction | 压缩没有产生摘要，或摘要长度越界 | 跳过本次；记录告警 |
| DataCode.CompactUnknown | 摘要阶段抛出了非 `DataResult` 的异常 | 包成失败结果返回，本次不提交 |
| DataCode.CompactWorkspaceLow | 压缩后剩余预算 < 40% | 拆分更大范围或减少摘要篇幅 |
| DataCode.CompactArchiveRequired | archive 写失败/不可写 | 中止提交，保留原日志 |

## 7. 加载与恢复

加载顺序：

1. 逐行读取 `log.jsonl`；丢弃不完整最后一行；忽略未知 `op`/`v` 并告警。
2. 应用 upsert/patch/truncate；最后一条 truncate 之后的条目视为不存在（但保留在文件中）。
3. 从日志重建计数器，与 `meta.json` 取 `max`。
4. 找最后一个 checkpoint，校验：
   - checkpoint 行后的 marker/context/summary 是否齐全；
   - `archiveFile` 是否存在且行数/条目 id 与 index 一致；
   - 覆盖集合是否与日志可重算一致。
5. 校验失败：
   - archive 缺失 → 丢弃该 checkpoint（从原始日志重建投影，I-9）；
   - marker/context/summary 缺失或数量不符 → 视为坏 checkpoint，同样丢弃；
   - 折叠组找不到对应 checkpoint（提交点写失败、或写到一半崩溃）→ 整组丢弃，reason `checkpoint_missing`；
   - 孤立 `compact_marker`（没有配套折叠）→ 记录告警并丢弃该 marker。
6. 其余 `summary`/`compact_context` 无明显配对时保留但告警（不阻塞加载）。

修复策略：只追加修复记录（`patch`），不重写历史行。实现见 `src/context/session.ts` 的 `ContextSession.load()` 与 api.md §13.1：坏 checkpoint 与孤儿折叠的 marker 与同 checkpointId 的 summary/`compact_context` 打 `discarded`，被折叠且没有被任何存活 checkpoint 覆盖的原条目打 `archived:false`，原文回到投影；重载幂等（已 discarded 的 marker 不再重复报）。

## 8. 状态机

```text
idle ──trigger──► preparing ──stages ok──► archiving ──archive ok──► committing
  ▲                   │                        │                       │
  │                   └─ invalid/empty ────────┘                       ├─ checkpoint ok ─► applying ─► committed
  │                                                                   └─ archive fail ─► failed(no side effects)
  └──────────────────────── failed / committed / skipped ◄─────────────────────────────┘
```

状态字段在 `ContextManager` 内维护（`compactPhase`），不写入日志；日志只记录提交结果。

## 9. 与 rewind / fork 的交互（Phase 2）

- rewind：写 `truncate` 记录；若被截断范围早于最近 checkpoint，保留 checkpoint（历史仍可审计），投影按 truncate 后重算。
- fork：复制日志到新 session 目录，重分配 sessionId，保留 checkpoint 与 archive；msgRef 计数器随 meta 复制。
- 两者都不得重编号 entry id / msgRef。

## 10. 测试策略

| 用例 | 断言 |
| --- | --- |
| 预算计算 | 100%/50%/full 模式；max_output_tokens 扣减；非法值抛错 |
| 分带触发 | 低压带不压；高压带收益不足 `skipped(low_benefit)` 且零副作用；高压带收益达标提交；紧急带跳过收益门槛；两带都受 turn 上限 |
| mid_turn | `buildCompactCheck` 与 `CompactFlow` 用同一分带；`hasToolCalls === false` 不触发 |
| manual | 忽略分带与收益门槛，只受最小压缩量（`range_too_small`）与工作预算下限约束 |
| continuation | 过短/NO_REPLY/控制标记/超长均拒绝 |
| 提交 | 在第 1–6 步各注入一次失败，验证日志可见状态 |
| 分批摘要 | 正文超 `SUMMARY_CALL_CHARS` 时按批调用、`rangeOffset` 递增；只折叠已摘要前缀，尾部 range 不被归档且仍可投影；`maxPhaseRounds` 限制轮数 |
| 恢复 | 删除 archive、删除 marker、制造孤儿 summary，加载后投影正确 |
| 并发 | 重入返回 already_running；压缩期间新输入排队 |
| 预算下限 | 压缩后 < 40% 时拒绝提交 |
| 提交后用量 | 提交后自动写一条 `source: "estimate"` 的 `token_update`，`report().tokenSource` 立刻变 `estimate` |
