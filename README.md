# SwarmFlow

终端里的多智能体编程助手，主打性价比：强模型当大脑负责规划与把关，执行类工作派给便宜的弱模型，按角色独立配置模型与思考深度。多智能体编排、高质量工程规则与自由的端点配置都围绕这一点。

## 与主流 CLI 的差异

截至 2026-10，Claude Code 已有子代理、自动压缩与 checkpoint 回退，OpenCode 支持 75+ Provider，Codex CLI 锁定 OpenAI 端点；Agent-Manager、Pane 这类编排器管理的是多个互相独立的会话。SwarmFlow 走的是另一条路——用模型分工把成本压下来，用工程规则把质量锁住：

- **按角色配模型，成本自己定**：Queen 与 Reviewer 这类需要判断力的角色用强模型，Scout/Worker 的执行类工作派给便宜的弱模型；每个角色独立设置模型与思考深度（`/agents`），未设置的角色自动回落到 Queen 当前模型。大头 token 花在便宜模型上，强模型只花在决策与把关上。
- **工程规则内置，不靠模型自觉**：四角色互锁（独立复核兼安全面检查、结构化 JSON 交接）；压缩失败保留原历史重试、审批挂起在压缩期被降级、回合级 `/rewind` 连文件副作用一起回退。
- **进程内多智能体**：Queen 在同一个 Node 进程里派生子代理会话，用根任务板维护依赖边与阻塞关系，`await_event` 等结果，不拉起多个独立 CLI 会话，也没有外部编排器。
- **端点与账号自由**：Anthropic / OpenAI / Gemini 三类端点形态，另有 DeepSeek 的 Anthropic 兼容适配；`base_url` 官方端点或中转站任配；OpenAI（ChatGPT 账号）支持 OAuth 登录，其余用 API key。

单代理场景下它也是一个普通 CLI：MCP、skills（兼容 Codex / Claude Code）、后台 shell、中途结构化提问都有。

## 快速开始

```bash
swarmflow init   # 选择 Provider、设置 API key
swarmflow        # 启动会话
```

## 工作方式

| 角色 | 职责 |
|------|------|
| Queen | 理解需求、拆任务、派发、自己汇总并验收 |
| Scout | 只读代码库探索与命令取证（有 shell，无写权限） |
| Worker | 文件与 shell 全权限实施 |
| Reviewer | 用全新上下文独立复核改动与安全面 |

Queen 用根任务板（`task_create` / `task_update`）连依赖边并按需派发，不是固定的编排模板。

## Provider 兼容性

接口形态按 Claude Code、OpenCode 等工具的约定设计：

| Provider | 接口 | 思考深度 | 缓存策略 |
|----------|------|---------|---------|
| Anthropic | Messages API | adaptive + budget_tokens | `cache_control` 断点 |
| OpenAI | Chat Completions | `reasoning_effort` | `prompt_cache_key` 路由 |
| OpenAI | Responses | reasoning | 每次请求 |
| DeepSeek（Anthropic） | Messages 兼容 | `output_config.effort` | 服务端自动 prefix cache |
| DeepSeek / 其他开源模型 | OpenAI 兼容 | 各异 | 各异 |

DeepSeek 的 Anthropic 兼容端点会自动启用 prefix cache，无需手动标记 `cache_control`。

另有 Gemini（Generate Content API）端点适配。所有 Provider 的 `base_url` 都可指向官方端点或中转站；OpenAI 支持 ChatGPT 账号 OAuth 登录，其余 Provider 用 API key（保存在 `~/.swarmflow/.env`）。

## 会话控制

- `/rewind` 回退到任意 turn，文件编辑与 bash 副作用通过反向 patch 和 mutation 记录回退
- `/fork` 把当前会话分叉到新方向
- 会话持久化到磁盘：`swarmflow --resume` 恢复历史会话，`swarmflow --session` 管理与删除
- AGENTS.md 项目级记忆，跨上下文重置保留

## 中途提问与后台 Shell

模型可以用 `ask` 工具在执行中途暂停，向用户提结构化问题——多选、自定义输入、"继续讨论"。回答记录在会话审计日志中。

长时间运行的命令用 `bash_background`，返回唯一 ID 和日志路径；用 `read_file` 读日志、`kill_shell` 终止、`await_event` 等待结束，不阻塞主循环。

## 架构

```
┌────────────────────────────────────────────────────────┐
│  用户输入                                              │
│                                                        │
│      ▼                                                 │
│  Queen 会话  →  根任务板（依赖边、阻塞关系、结果回填） │
│                                                        │
│      ▼                                                 │
│  spawn 子代理：Scout / Worker / Reviewer（同进程并行） │
│                                                        │
│      ▼                                                 │
│  await_event 收结果  →  Queen 汇总、验收、向用户交付   │
└────────────────────────────────────────────────────────┘
```

核心是单一 Node.js 进程承载运行时。

## 命令

```
/help      分类帮助            /model      切换模型
/agents    配置子代理模型       /provider   管理 Provider
/permission 安全模式           /compact    压缩当前上下文
/rewind    回退 turn 与文件    /fork       分叉会话
/new       新建会话            /rename     重命名
/status    会话状态            /theme      切换主题
/usage     用量与统计          /init       生成 AGENTS.md
/plan      规划模式            /reviewer   代码审查
/skills    技能管理            /skills-creater  创建 Skill
/mcp       MCP 工具            /ask        旁路提问
```

命令全集见 `src/commands/`（按职责分域：`registration.ts` 装配内置命令，`session/`、`model/`、`provider/`、`workflow/`、`ecosystem/`、`ui/` 各放对应命令）。

## 模型配置

SwarmFlow 不随程序打包模型目录。云端模型需要在 `~/.swarmflow/settings.json` 的 `providers.<id>.models` 中手动声明，例如：

```json
{
  "providers": {
    "openai": {
      "models": [
        { "id": "gpt-5.4", "context_length": 400000 }
      ]
    }
  }
}
```

Provider 的 API key 不写入 `settings.json`，只保存在 `~/.swarmflow/.env`，键名为 `<PROVIDER>_API_KEY`（例如 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY`）；自定义 provider 使用同一规则。搜索密钥也放在该文件：`SERPER_API_KEY`、`TAVILY_API_KEY`、`EXA_API_KEY`、`BRAVE_API_KEY`。

模型的思考深度不会由本地目录判断；供应商返回的请求错误是最终依据。

## 项目结构

```
src/
├── cli.ts            # CLI 入口（Commander）
├── env.ts            # 环境变量与运行时常量
├── index.ts          # 公共 barrel：聚合各模块出口
├── cli/              # 交互式启动流程（init 向导、会话选择）
├── commands/         # 斜杠命令注册表与处理器
├── agents/           # Agent 定义与运行时
├── providers/        # Anthropic / OpenAI / DeepSeek 等适配器
├── session/          # 会话生命周期、rewind、子代理、工具循环
├── context/          # 上下文视图、摘要、日志投影
├── storage/          # 会话日志、归档、锁与存储修复
├── tools/            # 工具目录、运行时与执行器（catalog/runtime/exec）
├── documents/        # Office/PDF 等文档投影
├── attachments/      # 附件扫描、图片压缩与引用解析
├── models/           # 模型发现、选择与展示
├── config/           # 设置、模型配置、主题与能力表
├── mcp/              # MCP 客户端与服务器配置
├── auth/             # OpenAI OAuth 与令牌存储
├── permissions/      # 权限模式与 bash 审批分类
├── platform/         # 跨平台能力（浏览器、剪贴板、shell、代理）
├── ui/               # TUI 共享契约、选择器与文案
├── hooks/            # 生命周期钩子
├── lib/              # 通用纯函数与错误基类（路径、哈希、JSONC、行窗口、UTF-8、SystemError）
├── logging/          # 日志、进度与环境快照
├── security/         # 敏感文件与脱敏
├── tasks/            # 任务列表快照
├── skills/           # 技能加载
├── prompts/          # Agent 角色模板组装
└── browser-preview/  # 浏览器预览与设计助手

prompts/              # Agent 角色模板（queen/scout/worker/reviewer）
skills/               # 可插拔 Agent Skills（兼容 Codex / Claude Code）
tests/                # vitest 测试
scripts/              # 构建与安装脚本（SEA 打包、install.sh/ps1）
external/             # opentui（fork 的 TUI 渲染核心）等
```

每个模块目录都有 `index.ts` 作为对外唯一出口：模块之间只通过 `<模块>/index.js` 引用，模块内部文件不跨模块直连。运行期文件环和目录聚合环由 `node scripts/check-module-graph.mjs` 检查，新增跨模块入口必须通过对应 barrel。

错误分两层。throw 层统一走 `src/lib/errors.ts` 的 `SystemError`：错误码只在 `ErrorCode` 定义一次，载荷放进 `details`，判定写 `err.code === ErrorCode.X`，不再派生任何子类，消息提取只用 `errorMessage()`。data 层（工具结果、MCP 回执、子代理状态）继续返回结构化失败，不改成抛异常：`src/providers/response.ts` 的 `ToolResult` 用 `status` 表达成败、`code`（`ToolErrorCode`）表达类别、`message` 直接回传模型且不带前缀、`metadata` 承载回滚与多模态载荷；失败文案的 `Error: ` 前缀只在日志条目工厂加一次。

## 构建

```bash
npm install            # 安装依赖
npm run dev            # 开发运行 TUI（tsx 热载入）
npm run build          # 编译 TS 产物到 dist/ 并复制资源
npm run build:exe      # 构建 Node.js SEA 单文件可执行
npm test               # vitest 测试
npm run test:node      # Node.js 运行时冒烟测试
npm run typecheck      # 类型检查
```

## 平台要求

- CLI/TUI 运行与开发需要 Node.js ≥ 22.13.0；macOS（Apple Silicon）、Linux（x86_64、arm64）、Windows（x64、arm64）
- `npm run build:exe` 使用 Node.js SEA 与 `node:ffi`，需要 Node.js ≥ 26
- 无沙箱：shell 与文件工具以当前用户权限运行，用 `/permission` 管控破坏性操作

## 诊断日志

诊断日志始终开启，没有关闭开关。启动时即写入，用于排查崩溃与卡死。

输出位置：

- `~/.swarmflow/logs/swarmflow-<ISO 时间>-pid<PID>-<seq>.log`，单行 JSON，便于 grep/jq
- `~/.swarmflow/logs/last-heartbeat.json`：每 5 秒覆盖一次，崩溃前最后 5 秒内的运行时状态
- 进程 panic / 未捕获异常也会写入（`uncaughtException` / `unhandledRejection`）

记录的关键节点：cli 入口、`Session` 构造、`turn()` 进入/退出/异常、`asyncRunToolLoop` 入口。

崩溃复现后需要提供：崩溃前最后一个 `logs/swarmflow-*.log`（可能为空但要保留）、`logs/last-heartbeat.json`、终端上的完整 panic 输出和 Node.js 堆栈。

## 许可证

MIT。TUI 使用 OpenTUI（MIT）。
