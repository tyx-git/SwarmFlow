/**
 * SwarmFlow —— 公共 barrel 重导出。
 *
 * 提供单一导入点访问所有公共 API：
 *
 *   import { Session, Agent, Config, SessionStore } from "swarmflow";
 *
 * @packageDocumentation
 */

// -- Config ---------------------------------------------------------------
export { Config } from "./config/index.js";
export type { ModelConfig, MCPServerConfig } from "./config/index.js";
export { type ResolvedPaths, resolveAssetPaths, getBundledAssetsDir } from "./config/index.js";
export { getContextLength, getMultimodalSupport, getWebSearchSupport } from "./config/index.js";
export { HOME_DIR } from "./env.js";

// -- Dotenv ---------------------------------------------------------------
/** 加载 ~/.swarmflow/.env 到进程内注册表；密钥不写入 process.env。 */
export { getDotenvKey, loadDotenv, resolveDotenvRef, setDotenvKey, unsetDotenvKey } from "./config/index.js";

// -- MCP 配置 -----------------------------------------------------------
/** 从配置加载 MCP 服务器列表。 */
export { loadMcpServers } from "./mcp/index.js";

// -- 模型发现 ------------------------------------------------------
/** 从远程服务器发现可用模型。 */
export { fetchModelsFromServer, type DiscoveredModel } from "./models/index.js";

// -- Session --------------------------------------------------------------
/** 核心会话类——管理生命周期、工具执行、子代理。 */
export { Session } from "./session/index.js";

// -- 上下文渲染 ----------------------------------------------------
/**
 * 上下文压缩相关标记和工具函数。
 * compact_marker 标签用于标识已被压缩的上下文区域。
 */
export { COMPACT_MARKER_ROLE, isCompactMarker, type CompactMarker } from "./context/index.js";
export { CONTEXT_ID_KEY, injectContextIdTag } from "./context/index.js";
export { mergeConsecutiveSameRole } from "./context/index.js";

// -- Agent ---------------------------------------------------------------
/**
 * Agent 核心执行单元。
 * isNoReply / NO_REPLY_MARKER 用于识别 provider 的"无可见回复"哨兵。
 */
export { Agent, type AgentResult, isNoReply, NO_REPLY_MARKER } from "./agents/index.js";

// -- Provider（基础类型） -----------------------------------------------
/**
 * 所有 Provider 的共同接口和类型。
 * BaseProvider 是每个具体 Provider（Anthropic/OpenAI/DeepSeek 等）的基类。
 */
export type { ImageBlock, ToolDef, ToolCall, Citation, Message, MessageRole, SendMessageOptions } from "./providers/index.js";
export { ToolResult, Usage, ProviderResponse } from "./providers/index.js";
export { BaseProvider } from "./providers/index.js";

// -- 原语 -----------------------------------------------------------
/** 消息块原语——prompt、context、combine 用于组装系统提示。 */
export { prompt, context, combine, type MessageBlock } from "./context/index.js";

// -- 网络重试 --------------------------------------------------------
/**
 * 网络错误重试策略。
 * isRetryableNetworkError 判断是否为可重试错误；
 * retrySleep 是带指数退避的等待。
 */
export {
  isRetryableNetworkError,
  computeRetryDelay,
  retrySleep,
  MAX_NETWORK_RETRIES,
} from "./lib/index.js";

// -- 进度报告 ---------------------------------------------------------
/**
 * 进度事件系统。
 * ProgressReporter 用于向 TUI 推送实时进度；
 * ConsoleProgress 是 CLI 模式的控制台实现。
 */
export {
  type ProgressLevel,
  type ProgressEvent,
  type ProgressCallback,
  ProgressReporter,
  ConsoleProgress,
} from "./logging/index.js";

// -- 持久化 ----------------------------------------------------------
/** SessionStore：会话列表、恢复、持久化。 */
export {
  SessionStore,
} from "./storage/index.js";

// -- 命令 -------------------------------------------------------------
/**
 * 斜杠命令（/model、/provider、/usage 等）注册表。
 * buildDefaultRegistry 构建默认命令集；
 * registerSkillCommands 将技能加载为命令。
 */
export { CommandRegistry } from "./commands/index.js";
export type { SlashCommand, CommandContext, ShowMessageFn } from "./commands/index.js";
export { buildDefaultRegistry } from "./commands/index.js";
export { registerSkillCommands } from "./commands/index.js";

// -- 技能 -----------------------------------------------------------
/**
 * 技能（Skills）加载和解析。
 * 技能是预定义的提示模板，可扩展 Agent 能力。
 */
export {
  loadSkills,
  resolveSkillContent,
  type SkillMeta,
} from "./skills/index.js";

// -- 模板 ------------------------------------------------------------
/**
 * Agent 模板加载和系统提示组装。
 * 模板定义在 prompts/templates/ 目录。
 */
export {
  loadTemplate,
  loadTemplates,
  assembleSystemPrompt,
  type PromptRecipe,
} from "./prompts/index.js";

// -- 工具 ----------------------------------------------------------------
/**
 * 内置工具集（Bash、Edit、Read、Grep 等）。
 * BASIC_TOOLS_MAP 是工具名到 ToolDef 的映射；
 * executeTool 是工具的默认执行器。
 */
export { BASIC_TOOLS, BASIC_TOOLS_MAP } from "./tools/index.js";
export { executeTool } from "./tools/index.js";
export { FIND_SYMBOL, toolFindSymbol } from "./tools/index.js";
export { JQ, toolJq } from "./tools/index.js";

/**
 * Agent 间通信工具：spawn、kill_agent、check_status、await_event、ask。
 * 这些工具用于多智能体蜂群编排。
 */
export {
  SPAWN_TOOL,
  KILL_AGENT_TOOL,
  CHECK_STATUS_TOOL,
  AWAIT_EVENT_TOOL,
  ASK_TOOL,
} from "./tools/index.js";

// -- Ask 协议 ---------------------------------------------------------
/**
 * Agent 向用户提问的数据类型（agent_question / approval）。
 * 用于工具执行前的权限审批和多选项询问。
 */
export {
  type AgentQuestion,
  type AgentQuestionItem,
  type AgentQuestionAnswer,
  type AgentQuestionDecision,
} from "./session/index.js";

// -- 文件附件 ----------------------------------------------------------
/**
 * 文件附件处理：processFileAttachments 解析用户附带的文件，
 * scanCandidates 扫描目录下可附加的候选文件。
 */
export { processFileAttachments } from "./attachments/index.js";
export { scanCandidates } from "./attachments/index.js";
export type { FileAttachResult, FileInfo } from "./attachments/index.js";

// -- TUI ------------------------------------------------------------------
/**
 * TUI 契约类型：ConversationEntry 是会话条目的类型化表示。
 * 注意：launchTui 由 external/opentui/main.tsx 提供；这里只导出 UI 契约类型，
 * 需要时直接从 external/opentui/main.js（构建产物）导入。
 */
export type {
  ConversationEntry,
  ConversationEntryKind,
  LaunchOptions,
} from "./ui/index.js";

// -- 版本 --------------------------------------------------------------
/** 当前 SwarmFlow 版本号。 */
export { VERSION } from "./env.js";
