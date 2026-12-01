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

- `budget <= 0` 或 `context_length` 缺失：抛 `E_CONTEXT_BUDGET_INVALID`，调用方不得发起请求。
- 预算来源优先级：模型配置 > 全局 settings > 默认（100%）。
- `full` 模式用于“窗口包含输出”的模型；默认 `effective` 预留输出空间。

### 1.3 阈值

| 阈值 | 值 | 作用 |
| --- | --- | --- |
| compact 触发 | `tokens > 80% * budget` | 自动压缩 |
| 压缩后工作预算 | 至少 `40% * budget` 留给后续工作 | 摘要过长或 continuation 过长时拒绝提交 |
| 硬上限（预检兜底） | `tokens >= budget` | 不再发请求，直接压缩或报错 |

阈值定义为 `DEFAULT_THRESHOLDS`：数值放 `src/env.ts` 的 `COMPACT_*` 常量，`src/context/compact/threshold.ts` 的 `resolveThresholds` 负责校验与覆盖；运行时可被 settings 覆盖但不暴露给模型。

## 2. 触发点

| 场景 | 触发条件 | 说明 |
| --- | --- | --- |
| before_turn | 新 turn 开始前，若 tokens > 80% | 压缩后再构建请求 |
| mid_turn | 工具轮次结束时，若 tokens > 80% | 与参考实现一致，避免工具循环内爆窗 |
| manual | 用户执行 `/compact` | 忽略阈值，但遵守最小收益约束 |
| auto | 自动压缩 | 每 turn 最多 `MAX_AUTO_COMPACTS_PER_TURN = 3` 次，超过后只告警 |
| 子会话 | — | 子会话 `canAutoCompact = false`，预算独立；父会话压缩不影响子会话 |

并发约束：

- 同一 session 同时只允许一个压缩任务（`isCompactInProgress`）；重入调用返回 `skipped: already_running`。
- 压缩期间不接收新输入（由上层 session 队列保证）；投影在压缩提交后重新计算。

## 3. compact 阶段

### 3.1 请求构造

1. 取活动窗口内可压缩范围：排除 protected 条目（§3.2）、最近 N 条/最近 X token、当前 turn 的进行中轮次。
2. 生成 continuation 请求：要求模型输出一段“后续工作说明”，并逐条摘要旧消息。
3. 将旧消息按 token 预算分组，每组一次 `summarize` 调用；单组摘要上限 `MAX_SUMMARY_CHARS = 20000`（字符，不是 token）。
4. 循环最多 `MAX_COMPACT_PHASE_ROUNDS = 10` 轮；每轮产出 `summaries[]`。
5. 若一轮没有产生任何摘要：`E_COMPACT_NO_REDUCTION`（已提交时 status=committed）。

### 3.2 保护规则

- `protectedTools`：工具名在列表中的 `tool_call`/`tool_result` 不压缩。
- 最近 `preserveRecentMessages` 条 / `preserveRecentTokens` token 不压缩；当前 turn 不压缩。
- 用户消息在摘要中保留**verbatim 片段**，不是全部丢弃：
  - `VERBATIM_USER_CAP = 4000` 字符
  - `VERBATIM_ASSISTANT_CAP = 4000` 字符
  - `VERBATIM_TOOL_CAP = 2000` 字符
- 系统提示条目永不压缩。
- thinking 密封块在摘要阶段不可改写；摘要只能引用其明文摘要（若存在）或标注省略。

### 3.3 continuation 校验

压缩完成后模型返回 continuation（后续工作说明），校验：

- 长度：`MIN_CONTINUATION_CHARS = 200` ≤ len ≤ `MAX_CONTINUATION_CHARS = 16000`；
- 不得是空串 / `<NO_REPLY>` / 控制标记（`COMPACT_CONTROL_MARKERS`）；
- 不含未闭合的代码围栏或工具调用语法（避免把 continuation 当工具调用执行）；
- 失败：`E_COMPACT_CONTINUATION_INVALID`，不提交，保留原状态。

## 4. 摘要格式

每条 `summary` 条目的 `content.text` 使用固定结构，便于投影与审计：

```markdown
[Compressed conversation section]
<2–6 句摘要：目标、决定、结论、未决事项>

[blockId | N messages | topic: "..."]
```

规则：

- `topic` 可选，20 字以内；`N` 为覆盖条目数。
- `coveredEntryIds` 去重、按日志顺序；`coveredRefs` 记录首尾 `m` 编号。
- 单条摘要超过 `MAX_SUMMARY_CHARS`：拆成多个摘要条目（同一 `compactIndex`），不允许截断正文。
- 摘要不得包含未转义的 `§xxxx§` 标记；写入前剥离。

## 5. 提交协议（关键）

```text
1. 计算候选与 ranges；调用 summarize 生成 summaries + continuation
2. 校验：continuation 合法；stages 覆盖全部 range；压缩后剩余预算 >= 40%
3. 写 archive：archive/<checkpointId>.jsonl（temp + rename）与 index
4. 追加 compact_marker + compact_context + summary；对覆盖条目 patch(archived)
5. flush log.jsonl（以上记录全部落盘）
6. 追加 checkpoint 行（最后一记录，seq 递增）        ← 唯一提交点
```

失败边界（按实现）：

- 第 1–2 步失败：丢弃 stages，日志不变，返回 `failed`。
- 第 3 步失败：`E_COMPACT_ARCHIVE_REQUIRED`，不追加任何日志记录。
- 第 4–5 步失败：无 checkpoint；加载时无 checkpoint 的 marker/summary 会被当作普通条目（当前不自动回滚，Phase 2 补加载修复）。
- 第 6 步失败：checkpoint 未落盘 = 未提交；同上，需在加载时清理孤儿 marker/summary。

**提交点 = checkpoint 追加成功；之后不再修改本次压缩涉及的内存状态。**

归档保留：archive 文件在会话存活期不得清理到不可读；`search_context` 依赖 summary 正文与归档原始条目可检索（见 data-model §12）。

## 6. 错误码

| 错误码 | 触发 | 恢复 |
| --- | --- | --- |
| E_CONTEXT_BUDGET_INVALID | 预算 ≤ 0 或窗口缺失 | 修正 settings/model 配置 |
| E_COMPACT_CONTINUATION_INVALID | continuation 长度/内容不合法 | 重试压缩或降低贪心范围 |
| E_COMPACT_NO_REDUCTION | 压缩没有产生摘要 | 跳过本次；记录告警 |
| E_COMPACT_TURN_LIMIT | 单 turn 自动压缩超过 3 次 | 停止自动压缩，提示用户 |
| E_COMPACT_WORKSPACE_LOW | 压缩后剩余预算 < 40% | 拆分更大范围或减少 verbatim |
| E_COMPACT_ARCHIVE_REQUIRED | archive 写失败/不可写 | 中止提交，保留原日志 |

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
   - 孤立 `compact_marker`（无 checkpoint）→ 记录告警并忽略该 marker。
6. 其余 `summary`/`compact_context` 无明显配对时保留但告警（不阻塞加载）。

修复策略：只追加修复记录（`status`/`patch`），不重写历史行。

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
| 触发 | 80% 边界、mid_turn 工具循环、manual 忽略阈值 |
| continuation | 过短/NO_REPLY/控制标记/超长均拒绝 |
| 提交 | 在第 1–6 步各注入一次失败，验证日志可见状态 |
| 恢复 | 删除 archive、删除 marker、制造孤儿 summary，加载后投影正确 |
| 并发 | 重入返回 already_running；压缩期间新输入排队 |
| 预算下限 | 压缩后 < 40% 时拒绝提交 |
