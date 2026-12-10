# SwarmFlow 评测集

这里是**数据**，测试代码在 `tests/evaluation/`。分开的原因：数据要能被复用（换一套 harness、接 CI、给不同 agent 变体跑同一批用例），
而测试代码要能自由改断言口径而不动数据。

## 为什么这样设计

现阶段仓库还没有接入真实模型（`src/providers/*` 还是桩），所以评测走**离线确定性**路线：

1. **工具层**：直接调 `createToolDispatcher`，用真实文件系统，断言「模型给了什么 → 系统给出什么」；
2. **上下文层**：压缩、投影、检索都是纯逻辑，用种子日志驱动，断言不变量（不重编号、不物理删除、checkpoint 是唯一提交点……）；
   另有一个 92 轮的长任务场景，专门测**多轮压缩之后需求还能不能召回、会不会漂移**；
3. **Agent 层**：通过 `AgentSUT` 接口回放录制好的轨迹，算出步数/时长/消耗/成功率；
   接真 agent 后只需另写一个 `AgentSUT` 实现，数据与指标口径一行都不用改。
   另有一套**端到端脚本代理**（`tasks/loop-tasks.json`）不经过 SUT：它真的建工作区、真的调 dispatcher、
   真的起 shell 进程，因此耗时与 token 是现场量出来的，用来验证执行链路本身。

这样评测可以进 CI、跑一次几秒钟、不烧 token，也不受模型波动影响。

## 目录

```text
evaluation/
  budgets.json                     指标门禁阈值（唯一的事实来源）
  tools/dispatch-cases.jsonl       工具调用用例（68 条）
  context/compact-cases.jsonl      压缩用例（18 条）
  context/projection-cases.json    投影用例（13 条）
  context/search-cases.json        检索排序/摘要用例（14 + 9 条）
  context/recall-cases.json        长任务需求召回用例（1 个 92 轮场景 / 8 条需求 / 9 条提问）
  tasks/tasks.json                 Agent 任务定义（6 个，含每任务预算）
  tasks/trajectories/<taskId>.json 每个任务的调用轨迹（回放用）
  tasks/loop-tasks.json            端到端脚本代理的任务与工具计划（4 个，真实执行）
```

对应的测试：

| 测试 | 覆盖 | 报告 |
| --- | --- | --- |
| `tests/evaluation/tool-dispatch.test.ts` | 参数校验、修复、权限、执行结果 | `tool-dispatch.json` |
| `tests/evaluation/context-compact.test.ts` | 压缩提交、跳过、失败与零副作用 | `context-compact.json` |
| `tests/evaluation/context-projection.test.ts` | 消息投影顺序、协议合法性、稳定前缀 | `context-projection.json` |
| `tests/evaluation/context-search.test.ts` | 排序、截断、摘录窗口 | `context-search.json` |
| `tests/evaluation/context-recall.test.ts` | 长任务多轮压缩后的需求召回、需求变更识别、目标漂移 | `context-recall.json` |
| `tests/evaluation/orchestration.test.ts` | 并发压缩/写日志/调工具、归档失败、命令超时与后台命令 | `orchestration.json` |
| `tests/evaluation/cache-stability.test.ts` | prompt cache 前缀稳定性、引用不重编号 | — |
| `tests/evaluation/durability.test.ts` | 只追加、rewind 截断、回放/投影幂等、归档物证、压缩中新增轮次不误归档 | — |
| `tests/evaluation/agent-metrics.test.ts` | 步数/时长/消耗/成功率/恢复率 | `agent-metrics.json` |
| `tests/evaluation/agent-loop.test.ts` | 真实 dispatch + 真实 shell 的端到端脚本代理 | `agent-loop.json` |

「报告」列为 `—` 的套件是**不变量型**：它们断言「不能发生什么」（不物理删除、不重编号、前缀不变），没有可聚合的数字，
失败即测试失败，因此不写指标报告。

## 怎么跑
```bash
pnpm test:evaluation          # 只跑评测
pnpm test                     # 全量（含原有单测）
```

跑完看 `.tmp/eval/report.md`（每次运行重建，汇总所有套件的指标与门禁）和 `.tmp/eval/<suite>.json`（机器可读，接 CI 用）。

## 指标口径

| 指标 | 定义 | 门禁 |
| --- | --- | --- |
| `toolAccuracy` | 用例结果与期望完全一致的比例 | 1.0 |
| `invalidDetectionRate` | 非法入参被识别出「结构 + 出错字段」的比例 | 1.0 |
| `repairRecall` | 该修复的入参被正确修复的比例 | 1.0 |
| `avgSteps` / `p95Steps` | 每任务平均/95 分位工具调用步数 | ≤ 5 / ≤ 8 |
| `avgDurationMs` | 每任务平均耗时（回放） | ≤ 4000（端到端脚本代理放宽到 `loopAvgDurationMsMax`，含真实进程启动开销） |
| `avgTokensPerTask` | 每任务平均计费 token（input + output + cache_write，cache_read 不计） | ≤ 5000 |
| `cacheHitRate` | `cacheRead / (input + cacheRead)` | ≥ 0.4 |
| `toolSuccessRate` | 工具调用成功比例 | ≥ 0.85 |
| `recoveryRate` | 失败后下一步成功恢复的比例 | 1.0 |
| `successRate` | 任务最终成功比例 | 1.0 |
| `budgetViolations` | 超预算任务清单 | 空 |
| `requirementRecall` | 长任务多轮压缩后，按需求提问仍能召回承载它的轮次的比例 | 1.0 |
| `supersessionAccuracy` | 需求被更新后能优先召回最新版本的比例 | 1.0 |
| `objectiveRetention` | 活动上下文里仍保留原始需求条目的比例（忠实摘要下必须 1.0） | 1.0 |
| `driftIds` | 压缩过程中丢掉的需求（上一轮还在、下一轮没了） | 空 |
| `compressionRatio` | `postTokens / archivedTokens`（同一 text 估算口径，只统计长会话用例） | ≤ 0.5 |

阈值都在 `budgets.json`，改阈值只改这一个文件；测试里的期望值不跟着改。

## 数据集格式

### `tools/dispatch-cases.jsonl`

一行一个用例：

```json
{
  "id": "read-file-start-line-zero",
  "requirement": "起始行必须从 1 开始；传 0 应被判为非法参数并指出字段",
  "tool": "read_file",
  "arguments": { "path": "a.txt", "start_line": 0 },
  "permissionMode": "read_only",
  "expect": { "status": "error", "code": "ToolInvalidArguments", "issuePaths": ["start_line"], "issueExpected": [">= 1"] }
}
```

需要跨调用状态的用例改用 `steps`（同一工作区顺序执行，每一步各带一份 `expect`；全部命中才算该用例匹配）：

```json
{
  "id": "bash-shell-busy",
  "requirement": "同一时刻只允许一个后台命令",
  "permissionMode": "reversible",
  "requires": "shell",
  "steps": [
    { "tool": "bash", "arguments": { "command": "node slow.cjs", "background": true }, "expect": { "status": "success" } },
    { "tool": "bash", "arguments": { "command": "echo second", "background": true }, "expect": { "status": "error", "code": "BashShellBusy" } },
    { "tool": "await_event", "arguments": {}, "expect": { "status": "success" } }
  ]
}
```

- `provider: false` 表示不注入 `searchContext`；`documents` 用于给 `search_context` 喂数据；
- `requires: "shell"` 的用例在找不到 shell 的机器上跳过；
- 期望只写「结构 + 出错字段 + 正文数据」，不写实现措辞；
- 可选 `contentIncludes` / `contentExcludes` / `contentOrder` 校验正文内容与顺序。

### `context/compact-cases.jsonl`

`seed` 是种子日志（system / user / assistant / reasoning / tool_call / tool_result / token_update），`summarize.mode` 控制摘要生成的形态
（`valid` / `too_short` / `huge` / `partial` / `too_long` / `control_marker` / `no_reply`），`expect` 用语义 flag 断言：`coveredEntries`、
`summaryEntries`、`checkpointCount`、`appendedKinds`、`originalEntriesRetained`、`postTokensWithinBudget`、`logUnchanged`、
`archivedTypes`、`archivedToolNames`、`survivedToolNames` 等。

- 可选 `origin`（`auto` / `manual` / …）：`manual` 用于验证「手动压缩不看阈值」；
- 可选 `preserveRecentMessages` / `preserveRecentTokens`：保留窗口的条数与 token 预算；
- 可选 `protectedTools`：不该被折叠的工具名；
- `measuresCompression: true` 标记「长会话」用例，只有它们计入压缩比 —— 几轮闲聊折叠后摘要比原文更长是正常的
  （continuation 有最小长度要求），算进去会让指标失去意义。

### `context/projection-cases.json` / `context/search-cases.json`

投影用例断言 `roles`、`messageCount`、`stablePrefixEnd`、`toolCallIds`、`toolResultIds`、`thinkingTexts`、`errorCount`、
`ephemeralTailCount`、`errorCode`；
检索用例只断言**排序结果**（不给实现内的打分权重），摘录用例断言窗口长度与省略号位置。

### `context/recall-cases.json`

一个 92 轮的仿真长任务：`script` 描述每轮说什么（支持 `repeat {count, startTurn, of}` 与 `{i}` 占位），
`requirements` 是任务开始时提出的 8 条需求（含一条中途被更新为更严格版本的性能需求），
`compactions` 指定在第 34 / 52 / 60 轮各压缩一次，`queries` 是压缩全部结束后要问的问题。

harness 用两种摘要器各跑一遍，把「系统能力」和「摘要器质量」分开：

- `faithful`：摘要里保留命中的需求原文 —— 用来断言系统本身不丢东西（`objectiveRetention`、`driftIds` 必须完美）；
- `lossy`：摘要只留前 100 字符 —— 用来量化「摘要器退化时会丢多少、是否还会继续漂移」。

无论摘要好坏，`requirementRecall` 都必须是 1.0：原始条目都归档了，检索（`search_context`）必须能把它们找回来。
这是「长任务不丢目标」的最后一道保险。

### `tasks/tasks.json` + `tasks/trajectories/*.json`

任务定义给出 `budget: {maxSteps, maxDurationMs, maxTokens}`；轨迹文件是同一任务的一次完整调用序列
（`tool`、`arguments`、`status`、`durationMs`、`tokens`）。`ReplayAgentSUT` 把它当被测 agent 的输出，因此
`tests/evaluation/agent-metrics.test.ts` 里的数字（4 步、2716.67ms、3960 token、cache 命中 42.71%）是**由数据算出**的。

### `tasks/loop-tasks.json`

```json
{
  "id": "recover-from-missing-file",
  "prompt": "…",
  "budget": { "maxSteps": 6, "maxDurationMs": 30000, "maxTokens": 6000 },
  "plan": [{ "tool": "read_file", "arguments": { "path": "missing.txt" } }],
  "expect": { "files": { "recovered.txt": "recovered\n" }, "stepStatuses": ["error", "success", "success", "success"] }
}
```

`plan` 是脚本化代理的动作序列（替代模型决策），每个动作都走真实 `dispatcher.dispatch`；`expect` 断言最终产物
（`files`，值为 `null` 表示该文件必须不存在，用于验证改名/删除）、每步状态（`stepStatuses`）与最后一步正文
（`lastContentIncludes`）。`documents` 可选，用来给 `search_context` 注入检索源。

四个任务分别覆盖：新增文件后读回并用 shell 核对、读到不存在的文件后自我纠正、改名 + 改内容（一处补丁两处副作用）、
压缩后用检索找回被折叠的约束。

## 接真实 agent

```ts
import type { AgentSUT } from "./harness/sut.ts";

class LiveAgentSUT implements AgentSUT {
  async run(task) {
    // 跑真实 agent loop，把每一步的 tool / tokens / duration 记录下来并返回
    return { taskId: task.id, outcome: "success", steps };
  }
}
```

`evaluateAgentTasks(sut)` 的指标口径、预算门禁、报告格式都不用变。

## 已知边界

- **不评测模型质量**（回答好坏、代码正确性），只评测 harness 行为与可观测工程指标；
- **未覆盖的工具**：`docx/tools/toolist.md` 里规划的 `grep`/`glob`/`task_*`/`spawn`/`kill_agent` 等尚未实现，实现后需要补用例；
- **多 agent 编排**只有提示词契约（`prompts/templates/worker/`），没有运行时，因此编排评测目前只覆盖「并发 + 失败恢复 + 零副作用」；
- 「checkpoint 失效后从原始日志重建」（`docx/context/README.md` 的 D-8 / 不变量 I-9）还没有加载入口，
  现在只验证到「归档物证齐全、原条目未删」这一层（见 `durability.test.ts`），等 session 层接上后再补；
- 轨迹数据是手工构造的代表性序列，用于锁定指标口径，不代表真实模型分布；
- 压缩用例的摘要器是 harness 里的桩（`faithful` / `lossy` / 各类退化形态），真实摘要模型的质量不在评测范围内。

## 评测发现的缺陷

- `minimum` / `maximum` / `enum` 约束在 `validateValue` 里不可达（类型分支提前 `return`），导致 `read_file.start_line`、
  `search_context.limit` 这类越界参数能一路穿透到执行器。用例 `read-file-start-line-zero`、`search-context-limit-zero`、
  `search-context-limit-too-large` 现在锁住这个行为，修复见 `src/tools/tooldispatch.ts` 的 `validateConstraints`。
- 压缩后活动窗口把「marker 之前未归档的条目」整体丢掉：`findActiveWindowStart` 直接返回 marker 下标 +1，
  而保留窗口与 `protectedTools` 的条目物理上排在 marker 之前，于是最近几轮（往往正是当前任务）在压缩后消失。
  修复见 `src/context/window.ts`（从 marker 向前回溯，遇到 `system_prompt` 停止）。
- 归档语义前后不一致：`visible` 只过滤 `archived && content === null`，归档但正文仍在的条目会继续投影进 provider 请求。
  修复见 `src/context/window.ts`（`archived` 即不投影，`compact_marker` 也不作为消息）。
- 嵌套压缩会丢摘要正文：`renderEntry` 对 `summary` / `compact_context` 落默认分支只输出类型名，
  第二次压缩时上一轮摘要的正文就没了；同时候选集只取 `view.visible`，旧摘要会被静默挤出活动上下文。
  修复见 `src/context/compact/flow.ts`。
- 检索对带标点的问句零命中：查询里的标点被当成待匹配字符，模型把「缓存断点？」原样传入时搜不到任何东西。
  修复见 `src/context/search.ts`（只削词首尾标点，保留「1.5 秒」这类词中标点）。
