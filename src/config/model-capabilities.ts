/**
 * 模型能力查找表与能力判定。
 *
 * 模型能力不从随程序发布的目录推断；用户配置的字段优先。
 */

import type { TransportProtocol } from "../providers/artifact.js";
import { THINKING_LEVEL_LIST } from "./thinking.js";

// ------------------------------------------------------------------
// 模型能力不从随程序发布的目录推断；用户配置的字段优先。
// ------------------------------------------------------------------

/** 把设置里面向用户的 protocol 别名转换为运行时枚举。 */
export function runtimeTransportProtocol(protocol: string | undefined): TransportProtocol | undefined {
  switch (protocol) {
    case "anthropic":
    case "anthropic-messages":
      return "anthropic";
    case "openai-responses":
    case "responses":
      return "responses";
    case "gemini":
    case "gemini-generate-content":
      return "gemini";
    case "openai-chat":
    case "openai-chat-completions":
    case "chat":
      return "chat";
    default:
      return undefined;
  }
}

// ------------------------------------------------------------------
// 每个模型的思维链级别
// ------------------------------------------------------------------

/** 返回模型可用的思考深度候选；最终支持情况由供应商确认。 */
export function getThinkingLevels(_model: string): string[] {
  // 模型能力由供应商在实际请求时确认；先展示用户配置的默认档位。
  return [...THINKING_LEVEL_LIST];
}

/** 解析有效的上下文长度：只认显式配置，未配置时为 0。 */
export function getContextLength(_model: string, contextLength = 0): number {
  return contextLength > 0 ? contextLength : 0;
}

/** 解析多模态支持：只认显式配置，未配置时为 false。 */
export function getMultimodalSupport(_model: string, explicit?: boolean): boolean {
  return explicit ?? false;
}

/** 解析原生网络搜索支持：只认显式配置，未配置时为 true。 */
export function getWebSearchSupport(_model: string, explicit?: boolean, _provider?: string): boolean {
  return explicit ?? true;
}

// ------------------------------------------------------------------
// 环境变量解析
// ------------------------------------------------------------------

