// token 估算：没有 usage 时的后备计量。Phase 1 用字符/4 的启发式，可注入真实 tokenizer。
import type { LogEntry } from "./entry/types.js";

export interface TokenEstimator {
  countText(text: string): number;
  estimateEntry(entry: LogEntry): number;
  estimateMessages(messages: readonly Record<string, unknown>[]): number;
}

// 英文/代码的平均经验值；CJK 会低估，但只用于预算提示，不用于计费。
export const CHARS_PER_TOKEN = 4;

function serializeContent(content: unknown): string {
  if (typeof content === "string") return content;
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function entryText(entry: LogEntry): string {
  const content = entry.content as Record<string, unknown> | null;
  if (!content) return "";
  switch (entry.type) {
    case "reasoning":
    case "assistant_text":
    case "user_message":
    case "agent_result":
    case "system_prompt":
    case "compact_context":
    case "summary":
      return typeof content["text"] === "string" ? content["text"] : serializeContent(content);
    case "tool_call":
      return `${String(content["name"] ?? "")} ${serializeContent(content["arguments"])}`;
    case "tool_result":
      return typeof content["content"] === "string" ? content["content"] : serializeContent(content);
    default:
      return serializeContent(content);
  }
}

export function createTokenEstimator(countText?: (text: string) => number): TokenEstimator {
  const count = countText ?? ((text: string) => Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN)));
  return {
    countText: count,
    estimateEntry: (entry) => {
      if (entry.apiRole === null && entry.type !== "summary") return 0;
      const text = entryText(entry);
      return text.length === 0 ? 0 : count(text);
    },
    estimateMessages: (messages) => {
      let total = 0;
      for (const message of messages) {
        total += count(serializeContent(message));
      }
      return total;
    },
  };
}

export const defaultTokenEstimator = createTokenEstimator();
