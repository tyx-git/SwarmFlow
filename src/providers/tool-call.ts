/** 工具调用参数的收口解析与中断流式 JSON 修复。 */

import { type ToolCall } from "./types.js";

export function finalizeToolCall(
  id: string,
  name: string,
  rawArguments: string,
  sourceLabel?: string,
): ToolCall {
  const normalizedRaw = rawArguments || "";
  try {
    return {
      id,
      name,
      rawArguments: normalizedRaw,
      arguments: normalizedRaw ? JSON.parse(normalizedRaw) as Record<string, unknown> : {},
      parseError: null,
    };
  } catch {
    const label = sourceLabel ?? (name || "tool");
    return {
      id,
      name,
      rawArguments: normalizedRaw,
      arguments: {},
      parseError: `Failed to parse ${label} tool arguments as JSON (${normalizedRaw.length} chars).`,
    };
  }
}
