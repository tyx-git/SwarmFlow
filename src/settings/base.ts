import { homedir } from "node:os";
import { join } from "node:path";
import { HOME_DIR } from "../env.js";
import type { ThemeMode } from "../env.js";
import type { SealedSchema } from "../providers/thinking/schema.js";
import type { ThinkingEncryption, TransportProtocol } from "../providers/thinking/types.js";

// 获取 SwarmFlow 主目录（~/.sf）
export function getSwarmflowHomeDir(): string {
  return join(homedir(), HOME_DIR);
}

// ------------------------------------------------------------
// 持久层：settings.json 里可以写什么（snake_case，字段全部可选）
// ------------------------------------------------------------

// settings.json 的根形状；全局与项目本地文件同构，合并规则见 io.ts。
export interface Settings {
  // 默认模型，格式 "provider:modelId"；仅在 currentModel 不可用时兜底
  default_model?: string;
  // 主代理默认思考深度
  thinking_level?: string;
  // /model 里可选的思考深度；缺省时用内置列表
  thinking_levels?: string[];
  // 主会话上下文预算百分比（1-100）
  context_budget_percent?: number;
  // 供应商表，键为供应商名；只从全局设置读取
  providers?: Record<string, ProviderEntry>;
  // 主题模式，默认 brief
  theme_mode?: ThemeMode;
  // 写入/编辑差异的显示方式，默认 compact
  diff_display?: "compact" | "full";
  // 权限模式：read_only / reversible / yolo
  permission_mode?: string;
  // 子代理是否继承父代理的 MCP 服务器与工具，默认 true
  sub_agent_inherit_mcp?: boolean;
  // 子代理是否继承父代理的钩子，默认 true
  sub_agent_inherit_hooks?: boolean;
  // fork 时是否复用父会话的 prompt cache 亲和键，默认 false
  fork_inherit_prompt_cache_key?: boolean;
  // 禁用的技能名
  disabled_skills?: string[];
  // MCP 服务器表，键即服务器名
  mcp_servers?: Record<string, MCPServerEntry>;
  // 是否写诊断日志（~/.sf/diag.jsonl），默认 false
  diagnostics?: boolean;
}

// 一个供应商的配置。云服务商只填 api_key_env，端点型供应商填 base_url + api_key。
export interface ProviderEntry {
  // 云服务商：API Key 所在的环境变量名
  api_key_env?: string;
  // 端点型供应商：基础 URL；存在即按端点处理
  base_url?: string;
  // 端点型供应商：API Key，省略时按 "local" 处理
  api_key?: string;
  // 选择器中显示的名字
  label?: string;
  // 线格式协议，默认 chat
  protocol?: TransportProtocol;
  // 该供应商下的模型；新配置用这里
  models?: ModelEntry[];
  // 旧版单模型本地供应商：模型 ID
  model?: string;
  // 旧版单模型本地供应商：上下文窗口
  context_length?: number;
  // 上次在该供应商下使用的模型与思考深度
  currentModel?: CurrentModel;
}

// 供应商下的单个模型。context_length 必填，其余缺省值由加载逻辑补。
export interface ModelEntry {
  // 发给端点的模型 ID
  id: string;
  // 上下文窗口；旧配置缺省时按 128000 处理
  context_length: number;
  // 单次请求的 max_tokens 上限
  max_output_tokens?: number;
  // 是否接受图像输入，默认 false
  multimodal?: boolean;
  // 是否支持原生网络搜索，默认 false
  web_search?: boolean;
}

// 上次选中的模型状态，仅用于恢复选择器
export interface CurrentModel {
  // 模型 ID
  model: string;
  // 上次使用的思考深度
  thinkingDepth?: string;
  // 对应的 ModelConfig.name（"provider:modelId"）
  configName?: string;
}

// settings.json 里的单个 MCP 服务器
export interface MCPServerEntry {
  // 传输类型，默认 stdio
  transport?: "stdio" | "sse";
  // stdio：启动命令
  command?: string;
  // stdio：命令行参数
  args?: string[];
  // sse：服务器 URL
  url?: string;
  // 子进程环境变量；值可写 ${ENV_VAR} 引用
  env?: Record<string, string>;
  // 允许透传给子进程的环境变量白名单
  env_allowlist?: string[];
  // 执行前需要用户确认的工具名
  sensitive_tools?: string[];
  // 是否禁用；禁用项不参与连接
  disabled?: boolean;
}

// ------------------------------------------------------------
// 运行时：加载/解析后交给上游的对象（camelCase，字段必填）
// ------------------------------------------------------------

// 一个可以直接发请求的模型；由 ProviderEntry + ModelEntry 解析得到。
export interface ModelConfig {
  // "provider:modelId"，选择器里的唯一键
  name: string;
  // 供应商名；同时用于日志与错误信息
  provider: string;
  // API 请求里的 model 参数
  model: string;
  // 已解析的 API Key（明文、${ENV}、OAuth 标记均已展开）
  apiKey: string;
  // 端点地址；缺省时用协议默认地址
  baseUrl?: string;
  // 采样温度
  temperature: number;
  // 单次请求输出上限
  maxTokens: number;
  // 上下文窗口
  contextLength: number;
  // 是否支持多模态输入
  supportsMultimodal: boolean;
  // 思维链预算；0 表示不限制
  thinkingBudget: number;
  // 是否支持原生网络搜索
  supportsWebSearch: boolean;
  // 线格式协议
  transportProtocol: TransportProtocol;
  // 思维链加密族
  thinkingEncryption: ThinkingEncryption;
  // 密封思维链负载的线格式；null 表示不发出也不接受
  sealedSchema: SealedSchema | null;
  // 未识别的配置项原样保留
  extra: Record<string, unknown>;
}

// UI 列表项：ModelConfig 的只读投影，不解析 API Key
export type ModelConfigEntry = Pick<ModelConfig, "name" | "provider" | "model"> & {
  // 配置里的原始值，可能含 ${ENV}
  apiKeyRaw: string;
  // 该 Key 当前能否解析成功
  hasResolvedApiKey: boolean;
};

// 可以直接连接的 MCP 服务器：MCPServerEntry 补齐连接参数后的结果。
// 字段名与 MCPServerEntry 保持一致，避免再引入一套 camelCase 翻译。
export interface MCPServerConfig {
  // settings.mcp_servers 的键
  name: string;
  // 传输类型
  transport: "stdio" | "sse";
  // stdio：启动命令
  command: string;
  // stdio：命令行参数
  args: string[];
  // sse：服务器 URL
  url: string;
  // 已展开 ${ENV_VAR} 的环境变量
  env: Record<string, string>;
  // 环境变量白名单
  env_allowlist?: string[];
  // 需要确认的敏感工具
  sensitive_tools?: string[];
}