# 投影管线

> 输入：`ContextLog`（见 data-model.md）。输出：`InternalMessage[]`，交给 provider adapter 转成 wire 格式。
> 本文档定义活动窗口、分组、四协议映射与缓存稳定性 C-1…C-5。实现路径：`src/context/{window,projection/api,projection/merge}.ts`。

## 1. 数据流总览

```
ContextLog.entries
  │ 1. findActiveWindowStart()     找最后一个 live compact_marker
  ▼
windowEntries（marker 之后）
  │ 2. buildActiveContextView()    展开 summary 覆盖，过滤 archived/discarded
  ▼
visibleEntries
  │ 3. groupByRound()              按 (turnIndex, roundIndex) 聚合 assistant 轮次
  ▼
groups（user / assistant-group / tool）
  │ 4. normalizeRoles()            合并连续同角色（可选）、校验工具协议
  ▼
InternalMessage[]
  │ 5. appendEphemeralTail()       runtimeState/hook context，不写日志
  ▼
projectToApiMessages 结果
```

每一步都是纯函数；同一份日志与同一份 options 必须产生相同结果（I-10）。

## 2. 活动窗口

```ts
export function findActiveWindowStart(entries: readonly LogEntry[]): number;
```

规则：

1. 从后向前找第一个 `type === "compact_marker"`、未被丢弃、且未被任何更晚 summary 覆盖的条目。
2. 以它下标 +1 为起点，再**向前吸收**连续的「可投影但未被折叠」条目（`discarded`/`apiRole === null` 跳过，`archived` 或已被覆盖则停止吸收，遇到 `system_prompt` 直接停）。这样压缩保留的最近 N 条消息与 `protectedTools` 调用会继续参与投影，不会因为排在 marker 之前而被吞掉——否则压缩后的上下文会以 assistant 消息结尾，丢掉当前任务。
3. 找不到 marker 则窗口起点为 0（从头投影）。`system_prompt` 条目始终在窗口之前，由投影单独渲染。
4. 窗口起点之前的条目不是“不存在”，而是“被摘要代表”：投影只跳过它们，恢复时仍可使用。

覆盖展开（`buildActiveContextView(entries)`）：

- 收集窗口内**未被丢弃**的 `summary` 条目的 `coveredEntryIds`，按 `summaryDepth` 递归展开（摘要可以覆盖摘要）。被打上 `discarded` 的 summary 不参与覆盖计算——它的覆盖范围随 checkpoint 一起失效。
- 构造 `covered: Set<string>`；被覆盖的原始条目与旧 summary 不投影。
- `discarded === true` 的条目跳过；`archived === true` 的条目**一律**跳过（无论正文是否仍在，归档即“已折叠进摘要”）。
- 若某 summary 的覆盖集合引用了不存在的条目：保留 summary、记录告警（不因孤立引用而丢弃摘要）。
- 可见性只有这一处定义（I-13）：`projectToApiMessages` 直接消费 `view.visible`，不再自己判一次。

## 3. 分组与排序

### 3.1 基本顺序

- 条目按日志顺序（seq）排列；投影不重排历史。
- 同一 `(turnIndex, roundIndex)` 的条目聚集为一个 assistant 轮次：`reasoning` → `assistant_text` → `tool_call`（可多个）→ `tool_result`（按调用顺序）。
- 同一轮次内出现多个 `assistant_text`：按日志顺序拼接为同一 assistant 消息的多个 text block（Anthropic）或单条 content（chat）。
- `agent_result`（apiRole=user）若出现在 assistant 轮次中间，推迟到该轮次结束后再投影为 user 消息，保证工具协议闭合。
- `no_reply` 不投影，但保留日志。

### 3.2 工具协议校验

- 每个 `tool_call` 必须在同一轮次内有一个 `tool_result`（按 `toolCallId` 匹配）；缺失时：
  - 若工具结果尚未到达（流式中途投影）→ 允许，尾部补空 `tool_result` 占位（仅投影层，不写日志）；
  - 若轮次已结束仍缺失 → 抛 `E_CONTEXT_PROJECTION_INVALID`，由调用方决定重试/丢弃。
- **反向同样非法**：`tool_result` 没有对应 `tool_call` 时也抛 `E_CONTEXT_PROJECTION_INVALID`。这条断言覆盖两条路径——轮次分组内发现的孤立结果，以及单独出现的 `tool_result` 条目（它的 assistant 轮次已被折叠）。缺少「call 早就发过」的合法性解释，静默补齐会让 OpenAI wire 直接 400。
- 同一 `toolCallId` 不允许重复结果（后到者丢弃并告警）。
- 切点安全是这条断言的上游保证：`selectFoldableEntries` 的 turn 原子性（见 api.md §5.1）保证正常路径不会产出孤儿，断言只是最后一道网。

### 3.3 角色合并

- 需要严格交替的 transport（多数 Anthropic 端点）启用 `mergeConsecutiveSameRole`：连续 user 消息合并为一条，连续 assistant 消息合并，`system`/`tool_result` 不参与合并。
- 合并只影响投影输出，不修改日志；合并后的消息保留首条的 `msgRef` 用于诊断。

## 4. InternalMessage

```ts
export type InternalMessage = Record<string, unknown>;

export interface ApiProjectionOptions {
  systemPrompt?: string;               // 快照；缺省回退到日志里最后一条 system_prompt
  resolveImageRef?: (refPath: string) => { data: string; media_type: string } | null;
  resolveReasoningState?: (value: unknown) => unknown | null;  // Phase 1 未接线，仅保留签名
  requiresAlternatingRoles?: boolean;
  enforceToolCallProtocol?: boolean;
  ephemeralTail?: string;              // 不写日志，标记 _ephemeral_tail
  estimator?: TokenEstimator;
}
```

内部消息形状（与参考实现一致）：

```ts
// system
{ role: "system", content: string }

// user / assistant 正文
{ role: "user", content: string, _context_id?: string }
{ role: "assistant", content: string, _context_id?: string }

// 工具调用（assistant 消息的一部分）
{ role: "assistant", content: string, tool_calls: [{ id, name, arguments }] }

// 工具结果
{ role: "tool_result", tool_call_id: string, tool_name: string, content: string,
  tool_summary?: string, _contentBlocks?: ToolContentBlock[] }

// 思考（明文或密封）
{ role: "assistant", thinking: { text: string, artifact?: unknown, encrypted?: string } }

// 图片块
{ type: "image", media_type: string, data: string }

// 动态尾部
{ role: "user", content: string, _ephemeral_tail: true }
```

## 5. 四协议映射

| 概念 | chat | messages（Anthropic） | responses | gemini |
| --- | --- | --- | --- | --- |
| system | messages[0] role=system | 顶层 `system` 参数 | `instructions` 或首条 system item | `systemInstruction` |
| assistant 正文 | assistant.content | assistant text block | message item role=assistant | parts[].text |
| 工具调用 | assistant.tool_calls | tool_use block | function_call item | parts[].functionCall |
| 工具结果 | role=tool + tool_call_id | user 消息里的 tool_result block | function_call_output item | parts[].functionResponse |
| 思考 | reasoning_content / 忽略 | thinking block（带签名原样回传） | reasoning item（encrypted_content） | thoughtSignature |
| 图片 | data URL content part | image block（base64） | input_image | inlineData |
| 缓存断点 | `prompt_cache_key`（可关） | `cache_control` 放在稳定前缀末尾 | `prompt_cache_key` | 不注入 |
| 尾部动态 | 最后一条 user | 最后一条 user | 最后一条 user item | 最后一个 user part |

约定：

- 投影层只输出 `InternalMessage`，**不**包含 wire 专有字段（如 `cache_control`、`encrypted_content` 的位置）；由 adapter 决定放置。
- 工具结果中的图片通过 `_contentBlocks` 携带，adapter 负责转 base64/data URL；`resolveImageRef` 失败时丢弃该块并在 `tool_result.content` 末尾追加 `[image omitted]`。
- reasoning 目前只取 `content.text`（多段以空行拼接进 assistant 的 `thinking`）；密封 reasoning 的 `content.encrypted` 原样透传。`resolveReasoningState` 已在签名中预留，Phase 1 **未接线**——投影不做 `ThinkingArtifact` 解析，adapter 拿到的是字符串。
- `ephemeralTail` 必须在角色归一化之后追加，且 adapter 不得在它之后放置缓存断点。

## 6. 缓存稳定性

| 编号 | 契约 | 理由 |
| --- | --- | --- |
| C-1 | 同一 turn 内系统提示使用快照，不在投影时重新组装 | 系统提示变化会让整段前缀失效 |
| C-2 | 已投影的 entry 顺序只增不改；rewind 之后的条目不再参与投影 | 重排会让缓存前缀断裂 |
| C-3 | 摘要在窗口前部以固定顺序插入（compact_context 在 summaries 之前），不修改既有条目位置 | 压缩本身必然改变前缀，但只改变一次，之后稳定 |
| C-4 | `_ephemeral_tail` 永不进入缓存断点；adapter 放置断点时跳过尾部 | 尾部每轮变化，放断点等于没有缓存 |
| C-5 | entry id / msgRef 不重编号；摘要覆盖范围使用持久化编号 | 任何重编号都会让后续引用与恢复不一致 |

实现建议：adapter 计算 `stablePrefixEnd`（最后一条非 ephemeral 的 user/tool_result 之后），Anthropic 的 `cache_control` 只加在 `stablePrefixEnd` 对应 block 上；OpenAI 的 `prompt_cache_key` 默认关闭，开启时由 session 配置传入。

## 7. 错误与失败模式

| 错误码 | 触发 | 处理 |
| --- | --- | --- |
| E_CONTEXT_PROJECTION_INVALID | 工具协议违规、角色无法归一化、未知 transport | 抛错并中止本次请求；记录 `error` 条目 |
| E_CONTEXT_LOG_CORRUPT | 日志行不可解析且非最后一行的截断 | 尽力加载其余行并告警；由调用方决定是否中止 |
| （告警） | 摘要引用缺失、图片解析失败、重复 tool_result | 记录 `status` 条目并继续 |

## 8. 与 provider adapter 的边界

- 投影层负责：消息语义、顺序、分组、缓存断点“位置建议”、ephemeral 标记。
- adapter 负责：wire 字段名、content block 形状、base64/URL、cache_control 具体字段、thinking 签名放置。
- adapter 不得：重新排序消息、合并/拆分工具调用、丢弃 thinking 签名、把 ephemeral 内容写回日志。

## 9. 与参考实现的差异

- 参考实现 `projection/api.ts` 直接消费 `LogEntry` 并内联 provider 差异；本设计把“语义投影”和“wire 转换”拆成两层，adapter 更薄。
- 参考实现把 `_context_id` 注入用户/assistant 消息；本设计保留字段，但只在诊断与日志中使用，是否注入 wire 由 adapter 决定（Phase 1 不注入）。
- 参考实现用 `mergeConsecutiveSameRole` 处理严格交替；本设计保留同一函数语义，但把“是否启用”交给 transport 配置。
