// 连续同角色合并：只合并文本 content，保留工具与 system 消息的边界。
import type { InternalMessage } from "./api.js";

export function mergeConsecutiveSameRole(messages: readonly InternalMessage[]): InternalMessage[] {
  const result: InternalMessage[] = [];
  for (const message of messages) {
    const role = message["role"];
    if ((role === "user" || role === "assistant") && result.length > 0) {
      const previous = result[result.length - 1];
      if (
        previous["role"] === role &&
        typeof previous["content"] === "string" &&
        typeof message["content"] === "string"
      ) {
        result[result.length - 1] = {
          ...previous,
          content: `${previous["content"]}\n\n${message["content"]}`,
        };
        continue;
      }
    }
    result.push(message);
  }
  return result;
}
