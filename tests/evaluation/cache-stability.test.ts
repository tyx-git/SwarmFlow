// 缓存稳定性评测：prompt cache 的命中依赖「已发送前缀逐字节不变」。
// 这里验证四件事：追加新轮次不改旧消息、投影幂等、临时尾巴不进稳定前缀、
// 压缩提交后引用不重编号且新前缀再次稳定。
import { describe, expect, it } from "vitest";

import { CompactFlow } from "../../src/context/compact/flow.js";
import {
  createAssistantText,
  createSystemPrompt,
  createTokenUpdate,
  createToolCall,
  createToolResult,
  createUserMessage,
} from "../../src/context/entry/factories.js";
import { JsonlContextLog } from "../../src/context/log.js";
import { ContextManager } from "../../src/context/manager.js";
import { projectToApiMessages } from "../../src/context/projection/api.js";
import { MemoryStore } from "../context/helpers.js";

const VALID_CONTINUATION = "The user is verifying compaction behavior. ".repeat(10).slice(0, 250);

function makeManager(): ContextManager {
  return new ContextManager({
    getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
    getBudgetPercent: () => 100,
  });
}

function seedConversation(): { store: MemoryStore; log: JsonlContextLog } {
  const store = new MemoryStore();
  const log = new JsonlContextLog(store);
  log.appendMany([
    createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow, a coding agent."),
    createUserMessage(log.ids.next("user_message"), 1, "read a.txt"),
    createAssistantText(log.ids.next("assistant_text"), 1, 1, "reading a.txt"),
    createToolCall(log.ids.next("tool_call"), 1, 1, {
      id: "call-1",
      name: "read_file",
      arguments: { path: "a.txt" },
    }),
    createToolResult(log.ids.next("tool_result"), 1, 1, {
      toolCallId: "call-1",
      toolName: "read_file",
      content: "line one\nline two",
    }),
  ]);
  return { store, log };
}

describe("前缀稳定性", () => {
  it("追加新一轮后，已发送的消息逐条不变", () => {
    const { log } = seedConversation();
    const first = projectToApiMessages(log.entries, {});
    expect(first.stablePrefixEnd).toBe(3);

    log.appendMany([
      createUserMessage(log.ids.next("user_message"), 2, "now update it"),
      createAssistantText(log.ids.next("assistant_text"), 2, 1, "updated"),
    ]);
    const second = projectToApiMessages(log.entries, {});

    expect(second.stablePrefixEnd).toBe(4);
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(second.messages.slice(first.messages.length).map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
  });

  it("同一份日志重复投影结果完全一致", () => {
    const { log } = seedConversation();
    log.appendMany([createUserMessage(log.ids.next("user_message"), 2, "second question")]);
    const once = projectToApiMessages(log.entries, { ephemeralTail: "Current time: 2026-01-01T00:00:00Z" });
    const twice = projectToApiMessages(structuredClone(log.entries), {
      ephemeralTail: "Current time: 2026-01-01T00:00:00Z",
    });
    expect(twice).toEqual(once);
  });

  it("临时尾巴不计入稳定前缀，换掉尾巴不影响前缀", () => {
    const { log } = seedConversation();
    const withoutTail = projectToApiMessages(log.entries, {});
    const tailA = projectToApiMessages(log.entries, { ephemeralTail: "Current time: 2026-01-01T00:00:00Z" });
    const tailB = projectToApiMessages(log.entries, { ephemeralTail: "Current time: 2026-01-02T00:00:00Z" });

    expect(tailA.stablePrefixEnd).toBe(withoutTail.stablePrefixEnd);
    expect(tailB.stablePrefixEnd).toBe(withoutTail.stablePrefixEnd);
    expect(tailA.messages.slice(0, withoutTail.messages.length)).toEqual(withoutTail.messages);
    expect(tailA.messages.at(-1)).toMatchObject({ role: "user", _ephemeral_tail: true });
    expect(tailA.messages.at(-1)).not.toEqual(tailB.messages.at(-1));
  });
});

describe("压缩后的引用与缓存", () => {
  it("压缩不重编号已有 msgRef，归档条目仍留在日志里", async () => {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store);
    log.appendMany([
      createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow, a coding agent."),
      createUserMessage(log.ids.next("user_message"), 1, "please look at src/app.ts"),
      createAssistantText(log.ids.next("assistant_text"), 1, 1, "reading the file"),
      createUserMessage(log.ids.next("user_message"), 2, "now change the parser"),
      createAssistantText(log.ids.next("assistant_text"), 2, 1, "applied the change"),
      createUserMessage(log.ids.next("user_message"), 3, "run the tests"),
      createTokenUpdate(log.ids.next("token_update"), 3, { inputTokens: 900, outputTokens: 120, source: "estimate" }),
    ]);
    const refsBefore = new Map<string, string>();
    for (const entry of log.entries) {
      const ref = entry.meta?.["msgRef"];
      if (typeof ref === "string") refsBefore.set(entry.id, ref);
    }
    expect(refsBefore.size).toBeGreaterThan(0);

    const flow = new CompactFlow({
      log,
      store,
      manager: makeManager(),
      preserveRecentMessages: 2,
      summarize: async (request) => ({
        summaries: request.ranges.map((range, index) => ({
          rangeIndex: index,
          text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
        })),
        continuation: VALID_CONTINUATION,
      }),
    });
    const result = await flow.run("auto");
    expect(result.status).toBe("committed");

    const after = new Map(log.entries.map((entry) => [entry.id, entry.meta?.["msgRef"]]));
    for (const [id, ref] of refsBefore) {
      expect(after.get(id)).toBe(ref);
    }

    const archived = log.entries.filter((entry) => entry.archived === true);
    expect(archived.length).toBeGreaterThan(0);
    expect(archived.every((entry) => after.get(entry.id) !== undefined)).toBe(true);

    const newRefs = log.entries
      .filter((entry) => !refsBefore.has(entry.id))
      .map((entry) => String(entry.meta?.["msgRef"] ?? ""))
      .filter((ref) => ref.length > 0);
    expect(newRefs.length).toBeGreaterThan(0);
    const numeric = (ref: string): number => Number(ref.replace(/^m/, ""));
    const maxBefore = Math.max(...[...refsBefore.values()].map(numeric));
    expect(Math.min(...newRefs.map(numeric))).toBeGreaterThan(maxBefore);
  });

  it("压缩后的前缀在追加新轮次时同样保持不变", async () => {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store);
    log.appendMany([
      createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow, a coding agent."),
      createUserMessage(log.ids.next("user_message"), 1, "please look at src/app.ts"),
      createAssistantText(log.ids.next("assistant_text"), 1, 1, "reading the file"),
      createUserMessage(log.ids.next("user_message"), 2, "now change the parser"),
      createAssistantText(log.ids.next("assistant_text"), 2, 1, "applied the change"),
      createUserMessage(log.ids.next("user_message"), 3, "run the tests"),
      createTokenUpdate(log.ids.next("token_update"), 3, { inputTokens: 900, outputTokens: 120, source: "estimate" }),
    ]);

    const flow = new CompactFlow({
      log,
      store,
      manager: makeManager(),
      preserveRecentMessages: 2,
      summarize: async (request) => ({
        summaries: request.ranges.map((range, index) => ({
          rangeIndex: index,
          text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
        })),
        continuation: VALID_CONTINUATION,
      }),
    });
    expect((await flow.run("auto")).status).toBe("committed");

    const afterCompact = projectToApiMessages(log.entries, {});
    expect(afterCompact.messages[0]).toMatchObject({ role: "system" });

    log.appendMany([
      createUserMessage(log.ids.next("user_message"), 4, "and ship it"),
      createAssistantText(log.ids.next("assistant_text"), 4, 1, "shipped"),
    ]);
    const afterAppend = projectToApiMessages(log.entries, {});

    expect(afterAppend.messages.slice(0, afterCompact.messages.length)).toEqual(afterCompact.messages);
    expect(afterAppend.messages.at(-1)).toMatchObject({ role: "assistant", content: "shipped" });
  });
});
