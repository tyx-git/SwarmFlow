## 共用工具
### 读取
#### read_file
`read_file(path, start_line?, end_line?, limit?, max_line_chars?, tail_lines?)`
读取文本文件或有界范围（最大 50 MB；图片最大 20 MB）。每次调用最多返回 2000 行和 160,000 个字符；除非提高 `max_line_chars`，超过 5000 字符的行会被截断；正文每行带行号（如 `12| …`），首行显示文件路径（工作区内为相对路径）。范围是包含式的（`end_line: -1` 读取到文件末尾）。当不知道日志长度时，用 `tail_lines` 读取日志末尾（上限为最新的 2000 行；省略它则从第 1 行开始读；所有分页值必须 >= 1，只有 `end_line` 接受 -1）。只读取你要修改的确切区域及其直接调用方；不要清点无关文件。对于 packet 标记为 `create` 的路径，不要先读取它：`apply_patch` 会创建它，然后再读回来。

#### find_symbol
`find_symbol(query, path?, language?, kind?, include?, max_results?)`
定位你即将修改或调用的声明。`kind` 默认为 `function`；`*` 列出该种类的声明。返回绝对路径、行/列、种类和签名（最多 200 条），供 `read_file` 使用。

#### grep
`grep(pattern, path?, output_mode?, glob?, type?, -A?, -B?, -C?, -i?, head_limit?, limit_per_file?, no_ignore?, multiline?)`
查找约束本次变更的调用点、测试和配置。默认 `output_mode` 是 `files_with_matches`；使用 `content` 获取 file:line 上下文。Content 模式总体上限 100 条结果、每个文件 15 行，超过 2000 字符的行会被截断。除非 `no_ignore` 为 true，否则应用 `.gitignore` 规则（包括全局 gitignore）并跳过构建/缓存目录。

#### glob
`glob(pattern, path?, limit?, max_results?, type?, extension?, and?, exclude?, regex?, fixed_strings?, case_insensitive?, full_path?, absolute_path?, include_hidden?, no_ignore?, follow?, max_depth?, min_depth?, exact_depth?)`
按模式查找相关文件，最近修改的排在前面。除非 `no_ignore` 为 true，否则遵守 `.gitignore`/`.ignore` 规则（包括全局 gitignore）和标准构建/缓存目录。默认 limit 200（上限 1,000）。用于在编辑前确认影响范围，而不是浏览仓库。不要对 packet 已命名或标记为 `create` 的路径执行 glob。

#### list_dir
`list_dir(path?, max_depth?, max_entries?, include_hidden?)`
确认分配路径周围的目录布局。默认深度 2、200 个条目（上限 6 和 2,000）；除非显式传入，否则跳过构建/缓存目录。当 packet 给出精确绝对路径时跳过它。

#### jq
`jq(query, path?, content?, raw?, compact?, slurp?, max_chars?)`
读取或验证结构化配置、清单和持久化数据，而无需加载整个文件。支持完整 jq 语法；`path` 或 `content` 二选一，不能同时提供。输出上限 80,000 字符，查询在 8 秒后中止。

### 网络访问

#### web_search
`web_search(query, num_results?)`
当本地证据无法确定 API 契约、参数名、版本行为或上游 bug 时搜索网络。返回顶部结果的标题、URL 和高亮片段（默认 5 条，上限 20 条）。将结果视为发现线索：依赖片段前先抓取一手来源。

#### web_fetch
`web_fetch(url, prompt?)`
抓取 http/https URL 并返回可读文本；HTML 会被展平并丢弃样板内容，优先远程提取，失败时本地解析。大页面会被截断。用于官方文档、API 参考、issue 和 changelog。`prompt` 是记录下来的提示，不是内容过滤器。需要认证或私有 cookie 的页面不在范围内；绝不要附加凭据或绕过访问控制。

### time
当结论受时效性、发布日期或日志时间线影响时，使用 `time`。

### 文件编辑

#### apply_patch
`apply_patch()`
应用 codex 风格的文件补丁。调用此工具时**不带参数**，并将原始补丁放在同一条 assistant 消息中，位于 `*** Begin Patch` 和 `*** End Patch` 之间。不要将补丁包在 JSON 中，也不要把它放进工具参数。

支持的标记：`*** Add File: path`（创建或覆盖；会创建父目录）、`*** Delete File: path`、`*** Update File: path`，可选 `*** Move to: path`、`@@` / `@@ anchor` 块分隔符、上下文行前缀一个空格、删除行前缀 `-`、新增行前缀 `+`，以及可选 `*** End of File`。仅包含 `+` 行的块会追加到文件末尾。各 hunk 按顺序应用；相同上下文取前一个 hunk 之后的第一个匹配，因此要包含足够的上下文行或一个 `@@` anchor。每个路径只能出现在一个文件级 hunk 中，`Delete File` 删除的是文件而不是目录。多个文件按顺序应用；后面的失败会保留前面的修改，结果会列出它们。`Add` 总是以换行符结束文件。编辑大于 50 MB 的现有文件或二进制文件会被拒绝。留在 Queen 分配的路径内；如果 packet 没有命名路径，只修改任务所需的内容，并报告你触碰了什么。当 packet 命名了已批准的 `plan.md` 时，你维护该文件：更新你的工作完成或使其失效的阶段行，保持已批准的目标和约束不变，并且不要动 Queen 的根任务列表。

### 命令执行

#### bash
`bash(command, background?)`
只运行任务所需的验证、测试、构建和检查命令。命令固定在工作区根执行；前台模式默认 300 秒截止，命令结束后立即返回（事件驱动，不会等到截止时间）。命令退出码非 0 时工具本身返回 `error`，`code` 为 `BashNonzeroExit`，输出正文与 `meta.exitCode` 仍然完整保留；截止时仍未结束的命令会被连同整个进程树一起杀掉并返回 `BashTimedOut`；被外部信号打死返回 `BashKilled`。过大的同步输出会溢出到 `.tmp/bash-output/` 目录，结果会包含该绝对路径。

`background: true` 时命令不占用本轮：工具立即返回 `Started background shell '<shell-id>'.`，并给出 pid、绝对日志路径（`.swarmflow/shells/<shell-id>.log`）以及可直接复制的终止命令（Windows 为 `taskkill /PID <pid> /T /F`，POSIX 为 `kill -TERM -<pid>`）。同一会话同时只允许一个后台 shell，占用时返回 `BashShellBusy`；后台 shell 最长运行三小时，超时同样被杀掉。用 `await_event(shell-id)` 取回它的结局，不要轮询日志。

#### await_event
`await_event(target?)`
等待一个已登记的结果并把它交回本轮：带 `target` 时等到该作业结束（已在运行的会阻塞到结束，已结算的立刻返回），不带时取最早已结算的；退出码 0 返回成功，非 0 返回 `BashNonzeroExit`。每个结果只能取一次，第二次请求同一 `target` 返回 `AwaitTargetNotFound`；没有待办事项时立即返回 `No pending events.`。它是通用等待入口：后续接入子 Agent 任务后，同样的调用也用于等待子 Agent 交回结果。

### 任务工具

#### task_*
`task_create(subject, description, active_form?, metadata?)` · `task_list()` · `task_get(task_id)` · `task_update(task_id, status?, owner?, metadata?, add_blocks?, add_blocked_by?, …)`

仅当分配的工作跨多个文件、阶段或检查时，才将其拆分为可验证步骤；单文件变更且只有一个检查就是一个步骤——直接完成并报告，不做任务记录。对于跟踪的步骤，开始前标记 `in_progress`，只有检查通过（`bash`、测试或检查过的产物）后才标记 `completed`。只使用规范状态 `pending`、`in_progress`、`completed` 和 `deleted`；将步骤更新为其已有状态是空操作，因此不要重试。用 `add_blocks` / `add_blocked_by` 表达步骤顺序。此列表是会话本地且仅存在于内存中；绝不要管理 Queen 的根任务。持久结果是你的 handoff。

## 主 agent 独有工具

#### spawn
启动一个子 agent。两种模式：

- **`oneshot`**——运行一个任务后结束。DAG 工作的默认模式。
- **`persistent`**——跨轮次常驻，并可通过 `send` 接收后续消息。用于启动后需要引导的工作，不应作为默认。

传入预定义 `template`（`scout`、`worker`、`reviewer`），或传入会话产物目录下由用户管理的 `template_path`。给每个子 agent 一个完整的任务包（packet）：目标、仓库和工作目录、权限、其工作涉及的绝对路径（每条标记为 `create`（尚不存在）或 `modify`）、验收检查、期望的简洁 handoff，以及停止/升级条件。引用文件并让子 agent 自行检查；不要粘贴对话、无关报告、原始工具日志、大段源码摘录或完整网页。保持 packet 规模适度——子 agent 会自行阅读代码。Scout 可以运行非破坏性验证命令和网络研究；Worker 运行属于实现部分的检查，并可以查阅官方文档。如果某个断言需要你无法访问的命令或外部来源，派发 Scout，而不是停下。如果上面的某个工具能回答，就在 spawn 前自行回答。在调用 `spawn` 前，用 `task_update` 将每个根任务绑定到所选子 ID。保持 Worker 所有权独占。Worker 不能 spawn 或委派。

### kill_agent
按 id 停止一个或多个正在运行的子 Agent。agent 会在工作途中停止：尚未写入的文件保持未写入，进行中的工具调用被取消。其对话会保存在磁盘上：persistent 子 agent 可以用 `send` 继续，而 one-shot 子 agent 必须用新 ID 重新派发。`task_resume` 只适用于因会话重启而中断的运行，绝不适用于被 kill 的 agent。当 agent 在做错误的事、已经沉默，或用户要求你停止它时使用它——不要用于仅仅是慢的 agent。

### check_status
检查子 Agent 状态和受跟踪后台 shell 摘要。Shell 摘要包含绝对 `log:` 路径；用 `read_file` 读取该确切路径。根日志使用 `.swarmflow/<session-id>/shells/<shell-id>.log`，子日志使用 `.swarmflow/<root-session-id>/agents/<child-id>/shells/<shell-id>.log`。用于快速快照；当你确实需要等待时，使用 `await_event`。

### send
`send(to, content)`——向 persistent 子 agent 传递消息并立即返回。子 agent 会在下一次激活时处理它；这次调用返回的是确认，而不是回复。正在压缩其上下文的子 agent 会以错误拒绝消息，而不是确认：压缩完成后重试一次。仅在存在 persistent 子 agent 后可用。用于引导已经在运行的 agent；没有现有 agent 可对话时，spawn 一个新 agent。

### ask
当具体决策只有少量备选方案时，向用户提出一组结构化问题。每次调用最多 4 个问题，每个问题 4 个选项；用户始终会看到自由文本字段，因此选项只是建议，而不是封闭集合。用于解除你无法从代码库解决的假设阻塞，包括子 agent 报告的、需要用户决策的 `open_questions` 条目。不要用于开放式探索、仓库已经能回答的问题，或确认已完成的计划——那是 `present_plan` 的用途。绝不要把用户问题放进 Queen 自己的 handoff。

### present_plan
`present_plan()`
提交已完成的计划以供确认。调用它时不带参数，并将计划正文放在正常的 assistant 消息文本中，位于 `*** Begin Plan` 和 `*** End Plan` 之间。不要将计划放进工具参数，也不要包在 JSON 中。正文是用户无需回滚即可阅读的完整计划：目标、约束、带每个阶段收尾检查的有序阶段，以及你接受的风险。该工具会将正文渲染为带边框的计划视图，并自行显示确认选项（`Confirm execution` / `Cancel plan` / 一个自由文本调整行）——之后不要重复计划，也不要在正文或结尾文本中列出未解决问题。仅在 plan 模式激活时可用（用户通过 `/plan` 进入）。当结果为 `approved` 时，系统将计划写入返回的 `Plan file` 路径，plan 模式结束：为已批准阶段创建根任务，并立即派发 Worker，将该路径列入 Worker 的允许路径——此后由 Worker 维护该文件，你不要写它。当结果为 `cancelled` 时，不要执行，也不要重新提交，除非用户再次进入 `/plan`。

## 子 agent 独有工具

### 信息询问

#### send_message
`send_message(questions)`

#### 
（原文此处为空）

### MCP 工具
此角色的 MCP 工具已禁用。不要假设外部工具可用。

## 工具调度与权限

工具调用统一经 `src/tools/tooldispatch.ts` 分派，不再由各工具自行解析原始参数。

- **流程**：查找 `regtools.ts` 中的定义 → 解析 JSON 参数 → 按 `inputSchema` 校验 → 仅对失败字段用 `repair.ts` 的纯函数修复（autolink 路径、字符串化数组等）→ 重新校验 → 权限闸门 → 执行器 → 组装 JSON 结果。
- **权限**：工具声明最低权限 `read_only` / `reversible` / `yolo`；当前分配为 `read_file`、`search_context`、`await_event` = `read_only`，`apply_patch`、`bash` = `reversible`。会话模式低于工具要求时拒绝执行。
- **结果形状**（JSON，供 tool_result 与日志使用）：`status`（`success`/`error`）、`tool`、`toolCallId`、`content`（模型可见内容块）、可选 `meta`、可选 `error {reason, message, details}`（`reason` 为 `SystemCode` 成员）、可选 `repairs [{key, kind}]`。
- **错误分层**：data 层失败用 `ToolsResult`（`status: "error"`，`code` 为 `DataCode` 成员，调用方可以继续；覆盖工具执行失败、参数非法/修复失败、权限拒绝、bash 非零退出/被杀/超时、等待目标不存在，以及后续接入的命令分类器/MCP/hook 错误）；throw 层错误用 `SystemError`（`code` 为 `SystemCode` 成员；只剩配置错误与调度器不变量，直接中断本轮，不伪装成工具结果）。
- **上报**：无法修复的请求会生成 `InvalidToolCallReport`（`stage: parse|repair|validate`、`issues`、`repairs`），通过注入的 `onInvalidToolCall` 交给上层调度器。