import { describe, expect, it } from "vitest";

import {
  createAssistantText,
  createCompactMarker,
  createReasoning,
  createSummary,
  createSystemPrompt,
  createToolCall,
  createToolResult,
  createTurnStart,
  createUserMessage,
} from "../../src/context/entry/factories.js";
import type { LogEntry } from "../../src/context/entry/types.js";
import { ContextManager } from "../../src/context/manager.js";
import { projectToApiMessages } from "../../src/context/projection/api.js";
import { mergeConsecutiveSameRole } from "../../src/context/projection/merge.js";
import { createTokenEstimator } from "../../src/context/token.js";
import { buildActiveContextView, findActiveWindowStart } from "../../src/context/window.js";

describe("active window", () => {
  it("以最后一个未被覆盖的 compact_marker 为界，但 marker 之前仍未折叠的条目继续投影", () => {
    const entries = [
      createUserMessage("user-001", 1, "one"),
      createCompactMarker("cm-001", 1, "auto_compact"),
      createUserMessage("user-002", 2, "two"),
    ];
    // user-001 既没被 summary 覆盖也没被归档：marker 只是「压缩过」的事实记录，
    // 不能凭它丢掉还在活动上下文里的消息（压缩会保留最近 N 条，它们排在 marker 之前）。
    expect(findActiveWindowStart(entries)).toBe(0);
    expect(buildActiveContextView(entries).visible.map((entry) => entry.id)).toEqual([
      "user-001",
      "user-002",
    ]);
  });

  it("marker 之前已被归档的条目不进入窗口", () => {
    const archived = createUserMessage("user-001", 1, "one");
    archived.archived = true;
    const entries: LogEntry[] = [
      archived,
      createCompactMarker("cm-001", 1, "auto_compact"),
      createUserMessage("user-002", 2, "two"),
    ];
    expect(findActiveWindowStart(entries)).toBe(2);
    expect(buildActiveContextView(entries).visible.map((entry) => entry.id)).toEqual(["user-002"]);
  });

  it("marker 被 summary 覆盖时不再划窗；summary 覆盖的条目不出现在可见列表", () => {
    const entries: LogEntry[] = [
      createUserMessage("user-001", 1, "one"),
      createCompactMarker("cm-001", 1, "auto_compact"),
      createSummary("sum-001", 1, "cp-001", "summary one", ["cm-001"], ["m00001"], 1),
      createUserMessage("user-002", 2, "two"),
    ];

    expect(findActiveWindowStart(entries)).toBe(0);
    const view = buildActiveContextView(entries);
    expect(view.visible.map((entry) => entry.id)).toEqual(["user-001", "user-002"]);
    expect(view.summaries.map((entry) => entry.id)).toEqual(["sum-001"]);
    expect(view.covered.has("cm-001")).toBe(true);
  });

  it("summary 覆盖 summary 时递归展开，仅投影最外层", () => {
    const entries: LogEntry[] = [
      createUserMessage("user-001", 1, "one"),
      createCompactMarker("cm-001", 1, "auto_compact"),
      createSummary("sum-001", 1, "cp-001", "inner", ["user-001"], ["m00001"], 1),
      createSummary("sum-002", 2, "cp-002", "outer", ["sum-001"], [], 2),
      createUserMessage("user-002", 2, "two"),
    ];

    const view = buildActiveContextView(entries);
    expect(view.summaries.map((entry) => entry.id)).toEqual(["sum-002"]);
    expect(view.visible.map((entry) => entry.id)).toEqual(["user-002"]);
    expect(view.covered.has("user-001")).toBe(true);
    expect(view.covered.has("sum-001")).toBe(true);
  });
});

describe("projection", () => {
  function baseEntries(): LogEntry[] {
    return [
      createSystemPrompt("sys-001", "You are helpful."),
      createUserMessage("user-001", 1, "hello"),
      createReasoning("rsn-001", 1, 1, "thinking"),
      createAssistantText("asst-001", 1, 1, "hi"),
      createToolCall("tc-001", 1, 1, {
        id: "call-1",
        name: "read_file",
        arguments: { path: "a.txt" },
      }),
      createToolResult("tr-001", 1, 1, {
        toolCallId: "call-1",
        toolName: "read_file",
        content: "file body",
      }),
    ];
  }

  it("system 置首；同一轮次的 assistant 文本与 tool_call 聚合，tool_result 跟随", () => {
    const { messages, stablePrefixEnd } = projectToApiMessages(baseEntries());
    expect(messages.map((message) => message["role"])).toEqual([
      "system",
      "user",
      "assistant",
      "tool_result",
    ]);

    const assistant = messages[2] as Record<string, unknown>;
    expect(assistant["content"]).toBe("hi");
    expect(assistant["tool_calls"]).toEqual([
      { id: "call-1", name: "read_file", arguments: { path: "a.txt" } },
    ]);

    expect(messages[3]).toMatchObject({
      role: "tool_result",
      tool_call_id: "call-1",
      tool_name: "read_file",
      content: "file body",
    });
    expect(stablePrefixEnd).toBe(3);
  });

  it("enforceToolCallProtocol 下缺失的 tool_result 抛 E_CONTEXT_PROJECTION_INVALID", () => {
    const entries = [
      createSystemPrompt("sys-001", "sys"),
      createUserMessage("user-001", 1, "hello"),
      createAssistantText("asst-001", 1, 1, "let me look"),
      createToolCall("tc-001", 1, 1, { id: "call-1", name: "read_file", arguments: {} }),
      createUserMessage("user-002", 2, "next"),
    ];

    let code: string | undefined;
    try {
      projectToApiMessages(entries, { enforceToolCallProtocol: true });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe("E_CONTEXT_PROJECTION_INVALID");
  });

  it("mergeConsecutiveSameRole 只合并相邻的 user/assistant 文本", () => {
    const merged = mergeConsecutiveSameRole([
      { role: "user", content: "a" },
      { role: "user", content: "b" },
      { role: "assistant", content: "c" },
      { role: "user", content: "d" },
    ] as never);
    expect(merged).toEqual([
      { role: "user", content: "a\n\nb" },
      { role: "assistant", content: "c" },
      { role: "user", content: "d" },
    ]);
  });
});

describe("token estimate", () => {
  it("默认按字符数 / 4 估算；无 apiRole 的条目不计入", () => {
    const estimator = createTokenEstimator();
    expect(estimator.estimateEntry(createTurnStart("ts-001", 1))).toBe(0);
    expect(estimator.estimateEntry(createUserMessage("user-001", 1, "hello world"))).toBe(3);
  });
});

describe("ContextManager", () => {
  it("按 context_budget_percent 折算预算并扣除 max_output_tokens", () => {
    const manager = new ContextManager({
      getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
      getBudgetPercent: () => 80,
    });
    expect(manager.budgetInfo()).toMatchObject({
      budget: 600,
      fullContext: false,
      effectiveContextLength: 800,
    });
  });

  it("full 模式不扣输出余量；非法百分比抛 E_CONTEXT_BUDGET_INVALID", () => {
    const manager = new ContextManager({
      getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
      getBudgetPercent: () => 50,
      getBudgetMode: () => "full",
    });
    expect(manager.budgetInfo().budget).toBe(500);

    const invalid = new ContextManager({
      getModelConfig: () => ({ context_length: 1000 }),
      getBudgetPercent: () => 0,
    });
    expect(() => invalid.budgetInfo()).toThrow();
  });

  it("compaction 仅在工具调用路径且超过触发阈值时建议", () => {
    const manager = new ContextManager({
      getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
      getBudgetPercent: () => 100,
    });
    const check = manager.buildCompactCheck();
    expect(check(600, 100, true)).toEqual({ compactNeeded: true, scenario: "mid_turn" });
    expect(check(600, 100, false)).toEqual({ compactNeeded: false, scenario: "before_turn" });
  });
});
