import { describe, expect, it } from "vitest";

import type { InternalMessage } from "../../src/context/projection/api.js";
import {
  TRUNCATION_MARKER,
  truncateLargeToolOutputs,
  type TruncateRequest,
} from "../../src/context/projection/truncate.js";

const countText = (text: string): number => Math.max(1, Math.ceil(text.length / 4));

function request(overrides: Partial<TruncateRequest> = {}): TruncateRequest {
  return {
    totalTokens: 1_000,
    budget: 1_000,
    emergencyPct: 0.95,
    countText,
    ...overrides,
  };
}

function toolResult(id: string, content: string): InternalMessage {
  return { role: "tool_result", tool_call_id: id, tool_name: "read_file", content };
}

// 20000 字符 ≈ 5000 token：远大于 keepPrefix+keepSuffix，裁一刀就能把用量拉回目标以下。
const LONG = "a".repeat(10_000) + "b".repeat(10_000);

describe("truncateLargeToolOutputs", () => {
  it("用量没进紧急带时原样返回", () => {
    const messages = [toolResult("call-1", LONG), toolResult("call-2", "small")];
    const result = truncateLargeToolOutputs(messages, request({ totalTokens: 900 }));

    expect(result.truncatedCount).toBe(0);
    expect(result.savedTokens).toBe(0);
    expect(result.messages[0]).toBe(messages[0]);
  });

  it("裁剪最长的 tool_result，保留首尾并插入标记", () => {
    const messages = [toolResult("call-1", LONG), toolResult("call-2", "short output"), toolResult("call-3", LONG)];
    const result = truncateLargeToolOutputs(messages, request({ protectRecentMessages: 0 }));

    expect(result.truncatedCount).toBe(1);
    const content = result.messages[0]?.["content"];
    expect(typeof content).toBe("string");
    const text = content as string;
    expect(text.includes(TRUNCATION_MARKER)).toBe(true);
    expect(text.startsWith("aaaa")).toBe(true);
    expect(text.endsWith("bbbb")).toBe(true);
    // 严格短于原文，否则省下的 token 抵不过标记。
    expect(text.length).toBeLessThan(LONG.length);
    expect(result.savedTokens).toBeGreaterThan(0);
    // 未选中的条目保持原引用。
    expect(result.messages[1]).toBe(messages[1]);
  });

  it("已含标记的条目不重复裁剪", () => {
    const already = `${"a".repeat(500)}\n\n...${TRUNCATION_MARKER} — original ~1000 tokens]...\n\n${"b".repeat(500)}`;
    const original = toolResult("call-1", already);
    const result = truncateLargeToolOutputs([original], request());

    expect(result.truncatedCount).toBe(0);
    expect(result.messages[0]).toBe(original);
  });

  it("最近的消息不参与裁剪", () => {
    const messages = [
      toolResult("call-1", "short"),
      toolResult("call-2", "short"),
      toolResult("call-3", LONG),
    ];
    const result = truncateLargeToolOutputs(messages, request({ protectRecentMessages: 1 }));

    expect(result.truncatedCount).toBe(0);
    expect(result.messages[2]).toBe(messages[2]);
  });

  it("不把代理对切成孤立代理", () => {
    // 每个表情占两个 UTF-16 单元，前缀/后缀切点都可能落在中间。
    const emoji = "😀".repeat(3_000);
    const result = truncateLargeToolOutputs([toolResult("call-1", emoji)], request({ protectRecentMessages: 0 }));

    expect(result.truncatedCount).toBe(1);
    const text = result.messages[0]?.["content"] as string;
    const loneSurrogate = /(?<![\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?![\udc00-\udfff])/;
    expect(loneSurrogate.test(text)).toBe(false);
    expect(text.indexOf(TRUNCATION_MARKER)).toBeGreaterThan(0);
  });

  it("预算不可算时不做任何裁剪", () => {
    const messages = [toolResult("call-1", LONG)];
    const result = truncateLargeToolOutputs(messages, request({ budget: 0 }));

    expect(result.truncatedCount).toBe(0);
    expect(result.messages[0]).toBe(messages[0]);
  });
});
