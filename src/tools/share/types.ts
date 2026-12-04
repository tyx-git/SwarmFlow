// 工具的公共契约：统一的成功结果、上下文与执行返回值。
// data 层失败作为值返回（ToolsResult），不可恢复错误直接 throw SystemError。
// 模型可见的 "Error: ..." 文本由 tooldispatch 统一渲染。

import type { ToolsResult } from "../../error/base.js";
import type { SearchProvider } from "../../context/search.js";
import type { PermissionMode } from "../../env.js";

// 工具返回给模型的内容块；图片块由 provider 适配器映射成各自的原生格式。
export type ToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string };

// 成功的工具结果：模型内容 + 给日志/UI 的元数据（meta 不发给模型）。
export interface ToolResult {
  content: ToolContentBlock[];
  meta?: Record<string, unknown>;
}

// 工具执行结果：成功时 message 为 ToolResult；失败时 message 为错误说明（string），
// code/cause 描述失败原因。
export type ToolOutcome = ToolsResult<ToolResult> | ToolsResult<string>;

export interface ToolContext {
  // 工作区根：工具相对路径一律以它为基准解析。
  workspaceRoot: string;
  // 当前模型是否支持图片输入；默认 true。
  supportsMultimodal?: boolean;
  // 零参数工具的外部输入：apply_patch 的补丁正文（运行时从 assistant 消息的
  // "*** Begin Patch" … "*** End Patch" 之间抽取，不经过 JSON 参数）。
  patchText?: string;
  // 压缩历史的检索入口；上下文存储落地后由 session 注入，未注入时
  // search_context 返回 DataCode.SearchContextUnavailable。
  searchContext?: SearchProvider;
}

export interface ToolDefinition<I> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  // 执行该工具所需的最低权限；tooldispatch 用它与会话模式比较。
  permission: PermissionMode;
  execute(input: I, ctx: ToolContext): Promise<ToolOutcome>;
}
