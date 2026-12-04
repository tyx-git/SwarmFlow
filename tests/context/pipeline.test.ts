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
import { buildActiveContextView, findActiveWindowStart, selectFoldableEntries } from "../../src/context/window.js";
import { DataCode } from "../../src/error/base.js";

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

  it("enforceToolCallProtocol 下缺失的 tool_result 抛 ContextProjectionInvalid", () => {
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
    expect(code).toBe(DataCode.ContextProjectionInvalid);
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

  it("归档条目即使正文仍在也不投影：可见性只有一份定义（I-13）", () => {
    const archived = createUserMessage("user-001", 1, "folded body");
    archived.archived = true;
    const entries: LogEntry[] = [
      createSystemPrompt("sys-001", "sys"),
      archived,
      createUserMessage("user-002", 2, "still here"),
    ];

    expect(archived.content).not.toBeNull();
    const { messages } = projectToApiMessages(entries);
    expect(messages.map((message) => message["content"])).toEqual(["sys", "still here"]);
  });
});

describe("fold candidates", () => {
  function entries(count: number): LogEntry[] {
    const list: LogEntry[] = [createSystemPrompt("sys-001", "sys")];
    for (let index = 1; index <= count; index += 1) {
      list.push(createUserMessage(`user-${String(index).padStart(3, "0")}`, index, "x".repeat(40)));
    }
    return list;
  }

  it("默认保留最近 20 条消息原文", () => {
    const selected = selectFoldableEntries(entries(25)).map((entry) => entry.id);
    expect(selected).toHaveLength(5);
    expect(selected[0]).toBe("user-001");
    expect(selected.at(-1)).toBe("user-005");
  });

  it("preserveRecentMessages 覆盖默认值", () => {
    expect(selectFoldableEntries(entries(10), { preserveRecentMessages: 2 }).map((entry) => entry.id)).toEqual([
      "user-001",
      "user-002",
      "user-003",
      "user-004",
      "user-005",
      "user-006",
      "user-007",
      "user-008",
    ]);
  });

  it("preserveRecentTokens 从末尾逐条让出，直到累计达到预算", () => {
    // 每条 "x".repeat(40) 估 10 token；预算 25 需要让出 3 条。
    const selected = selectFoldableEntries(entries(10), {
      preserveRecentMessages: 0,
      preserveRecentTokens: 25,
    }).map((entry) => entry.id);
    expect(selected).toEqual([
      "user-001",
      "user-002",
      "user-003",
      "user-004",
      "user-005",
      "user-006",
      "user-007",
    ]);
  });

  it("protectedTools 的调用与结果都不进候选", () => {
    const entriesWithTools: LogEntry[] = [
      createSystemPrompt("sys-001", "sys"),
      createUserMessage("user-001", 1, "a"),
      createToolCall("tc-001", 1, 1, { id: "call-keep", name: "search_context", arguments: {} }),
      createToolResult("tr-001", 1, 1, { toolCallId: "call-keep", toolName: "search_context", content: "r" }),
      createToolCall("tc-002", 1, 2, { id: "call-drop", name: "read_file", arguments: {} }),
      createToolResult("tr-002", 1, 2, { toolCallId: "call-drop", toolName: "read_file", content: "r" }),
    ];

    const selected = selectFoldableEntries(entriesWithTools, {
      preserveRecentMessages: 0,
      protectedTools: ["search_context"],
    }).map((entry) => entry.id);
    expect(selected).toEqual(["user-001", "tc-002", "tr-002"]);
  });

  // 一条完整轮次：reasoning → 文本 → 调用 → 结果。折叠必须整组进行，
  // 否则窗口里会留下没有 call 的孤儿 result（OpenAI wire 直接 400）。
  function turnEntries(): LogEntry[] {
    return [
      createUserMessage("user-001", 1, "read it"),
      createReasoning("rsn-001", 1, 1, "thinking"),
      createAssistantText("asst-001", 1, 1, "reading"),
      createToolCall("tc-001", 1, 1, { id: "call-1", name: "read_file", arguments: {} }),
      createToolResult("tr-001", 1, 1, { toolCallId: "call-1", toolName: "read_file", content: "body" }),
      createAssistantText("asst-002", 1, 2, "done"),
    ];
  }

  it("切点落在 turn 中间时整组退回窗口，投影不出现孤儿 tool_result", () => {
    // 保留最近 2 条会把 reasoning/文本/调用折在历史侧、结果留在窗口侧。
    const selected = selectFoldableEntries(turnEntries(), { preserveRecentMessages: 2 });
    expect(selected.map((entry) => entry.id)).toEqual(["user-001"]);

    const folded = turnEntries();
    for (const entry of folded) {
      if (selected.some((chosen) => chosen.id === entry.id)) entry.archived = true;
    }
    const { messages } = projectToApiMessages(folded, { enforceToolCallProtocol: true });
    // 整条轮次留在窗口里：调用与结果成对出现，没有孤儿。
    expect(messages.map((message) => message["role"])).toEqual(["assistant", "tool_result", "assistant"]);
  });

  it("反向切分（调用折叠、结果留下）也被整组退回", () => {
    // 保留最近 1 条：只有 asst-002 该留下，其余整组必须一起进候选或一起留下。
    const selected = selectFoldableEntries(turnEntries(), { preserveRecentMessages: 1 });
    expect(selected.map((entry) => entry.id)).toEqual([
      "user-001",
      "rsn-001",
      "asst-001",
      "tc-001",
      "tr-001",
    ]);
  });

  it("整组都在候选侧时照常折叠，不因原子性而放弃压缩", () => {
    const selected = selectFoldableEntries(turnEntries(), { preserveRecentMessages: 0 });
    expect(selected.map((entry) => entry.id)).toEqual([
      "user-001",
      "rsn-001",
      "asst-001",
      "tc-001",
      "tr-001",
      "asst-002",
    ]);
  });

  it("并行调用按 callId 跨距离配对，结果交错也在同一组", () => {
    const parallel: LogEntry[] = [
      createUserMessage("user-001", 1, "two files"),
      createAssistantText("asst-001", 1, 1, "reading both"),
      createToolCall("tc-001", 1, 1, { id: "call-a", name: "read_file", arguments: {} }),
      createToolCall("tc-002", 1, 1, { id: "call-b", name: "read_file", arguments: {} }),
      createToolResult("tr-001", 1, 1, { toolCallId: "call-a", toolName: "read_file", content: "a" }),
      createToolResult("tr-002", 1, 1, { toolCallId: "call-b", toolName: "read_file", content: "b" }),
    ];
    // 保留最近 1 条 = tr-002；两个调用与 tr-001 同属一个 turn，必须一起退回窗口，
    // 于是只剩 user-001 可折。
    const selected = selectFoldableEntries(parallel, { preserveRecentMessages: 1 });
    expect(selected.map((entry) => entry.id)).toEqual(["user-001"]);
  });
});

describe("projection protocol", () => {
  it("严格模式下孤立的 tool_result 抛 ContextProjectionInvalid", () => {
    const entries: LogEntry[] = [
      createUserMessage("user-001", 1, "hello"),
      createToolResult("tr-001", 1, 1, { toolCallId: "call-1", toolName: "read_file", content: "body" }),
    ];

    let code: string | undefined;
    try {
      projectToApiMessages(entries, { enforceToolCallProtocol: true });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe(DataCode.ContextProjectionInvalid);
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

  it("full 模式不扣输出余量；非法百分比抛 ContextBudgetInvalid", () => {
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
