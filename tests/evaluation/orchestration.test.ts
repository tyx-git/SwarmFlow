// 编排稳定性评测：并发压缩、并发日志写入、并发工具调用、归档失败、命令超时与后台命令。
// 这些场景在真实使用里会同时发生，指标（成功次数、残留副作用、重复提交）比单点断言更能说明问题。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { CompactFlow } from "../../src/context/compact/flow.js";
import { contextError } from "../../src/context/error.js";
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
import { JsonlContextStore } from "../../src/context/storage/jsonl.js";
import { PermissionMode } from "../../src/env.js";
import { executeAwaitEvent } from "../../src/tools/await_event.js";
import { executeBash } from "../../src/tools/bash.js";
import type { ToolResult } from "../../src/tools/share/types.js";
import { createToolDispatcher } from "../../src/tools/tooldispatch.js";
import { MemoryStore } from "../context/helpers.js";
import { EVAL_TOOL_DEFINITIONS, isShellAvailable } from "./harness/tool-cases.js";
import { createWorkspace, removeWorkspace, seedFixtureFiles } from "./harness/workspace.js";
import { checkEqual, writeSuiteReport } from "./harness/report.js";
import { DataCode } from "../../src/error/base.js";

const VALID_CONTINUATION = "The user is verifying compaction behavior. ".repeat(10).slice(0, 250);

// 各场景实测到的数字，测试末尾汇总成一份报告，便于和历次运行对比。
const observed = {
  concurrentCompactions: 0,
  committedCompactions: 0,
  rejectedCompactions: 0,
  concurrentAppends: 0,
  persistedRecords: 0,
  concurrentDispatches: 0,
  dispatchSuccesses: 0,
  archiveFailureCode: "",
  recordsBeforeArchiveFailure: -1,
  recordsAfterArchiveFailure: -1,
  timedOutShells: 0,
  orphanShells: -1,
};

function makeManager(): ContextManager {
  return new ContextManager({
    getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
    getBudgetPercent: () => 100,
  });
}

function seedCompactLog(store: MemoryStore): JsonlContextLog {
  const log = new JsonlContextLog(store);
  log.appendMany([
    createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow, a coding agent."),
    createUserMessage(log.ids.next("user_message"), 1, "please look at src/app.ts"),
    createAssistantText(log.ids.next("assistant_text"), 1, 1, "reading the file"),
    createToolCall(log.ids.next("tool_call"), 1, 1, { id: "call-1", name: "read_file", arguments: { path: "a.txt" } }),
    createToolResult(log.ids.next("tool_result"), 1, 1, {
      toolCallId: "call-1",
      toolName: "read_file",
      content: "file body",
    }),
    createUserMessage(log.ids.next("user_message"), 2, "now change the parser"),
    createAssistantText(log.ids.next("assistant_text"), 2, 1, "applied the change"),
    createUserMessage(log.ids.next("user_message"), 3, "run the tests"),
    createTokenUpdate(log.ids.next("token_update"), 3, {
      inputTokens: 900,
      outputTokens: 120,
      source: "estimate",
    }),
  ]);
  return log;
}

describe("并发压缩", () => {
  it("同一时刻只允许一次压缩提交，其余并发请求被 already_running 拒绝", async () => {
    const store = new MemoryStore();
    const log = seedCompactLog(store);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const flow = new CompactFlow({
      log,
      store,
      manager: makeManager(),
      preserveRecentMessages: 2,
      summarize: async (request) => {
        await gate;
        return {
          summaries: request.ranges.map((range, index) => ({
            rangeIndex: index,
            text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
          })),
          continuation: VALID_CONTINUATION,
        };
      },
    });

    const pending = Array.from({ length: 8 }, () => flow.run("auto"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const results = await Promise.all(pending);

    const committed = results.filter((result) => result.status === "committed");
    const skipped = results.filter((result) => result.status === "skipped");
    expect(committed).toHaveLength(1);
    expect(skipped).toHaveLength(7);
    expect(skipped.every((result) => result.status === "skipped" && result.reason === "already_running")).toBe(true);

    const checkpoints = await store.readCheckpoints();
    expect(checkpoints).toHaveLength(1);
    expect(store.records.at(-1)?.op).toBe("checkpoint");
    expect(log.entries.filter((entry) => entry.type === "compact_marker")).toHaveLength(1);

    observed.concurrentCompactions = results.length;
    observed.committedCompactions = committed.length;
    observed.rejectedCompactions = skipped.length;
  });
});

describe("并发日志写入", () => {
  it("同一 store 上的并发 append 不丢记录、不产生坏行", async () => {
    const root = createWorkspace("orchestration-log");
    try {
      const store = new JsonlContextStore(root);
      await Promise.all(
        Array.from({ length: 32 }, async (_, index) =>
          store.append([
            {
              v: 1,
              seq: index + 1,
              op: "upsert",
              ts: Date.now(),
              entry: createUserMessage(`user-${String(index + 1).padStart(3, "0")}`, 1, `message ${index + 1}`),
            },
          ]),
        ),
      );

      const entries = [];
      for await (const entry of store.readAll()) entries.push(entry);
      expect(entries).toHaveLength(32);
      expect(new Set(entries.map((entry) => entry.id)).size).toBe(32);
      expect(entries.map((entry) => entry.id)).toEqual(
        Array.from({ length: 32 }, (_, index) => `user-${String(index + 1).padStart(3, "0")}`),
      );
      observed.concurrentAppends = 32;
      observed.persistedRecords = entries.length;
    } finally {
      removeWorkspace(root);
    }
  });
});

describe("并发工具调用", () => {
  it("同一 dispatcher 上的并发调用各自保留自己的 toolCallId 与结果", async () => {
    const workspaceRoot = createWorkspace("orchestration-dispatch");
    seedFixtureFiles(workspaceRoot);
    try {
      const dispatcher = createToolDispatcher({
        definitions: EVAL_TOOL_DEFINITIONS,
        permissionMode: PermissionMode.Yolo,
        getContext: () => ({
          workspaceRoot,
          searchContext: { search: async () => [] },
        }),
      });

      const calls = [
        { tool: "read_file", toolCallId: "call-1", arguments: { path: "a.txt" } },
        { tool: "read_file", toolCallId: "call-2", arguments: { path: "b.txt" } },
        { tool: "apply_patch", toolCallId: "call-3", arguments: {}, payload: "*** Begin Patch\n*** Add File: made-1.txt\n+one\n*** End Patch\n" },
        { tool: "apply_patch", toolCallId: "call-4", arguments: {}, payload: "*** Begin Patch\n*** Add File: made-2.txt\n+two\n*** End Patch\n" },
        { tool: "apply_patch", toolCallId: "call-5", arguments: {}, payload: "*** Begin Patch\n*** Add File: made-3.txt\n+three\n*** End Patch\n" },
        { tool: "search_context", toolCallId: "call-6", arguments: { query: "cache breakpoint" } },
      ];
      const results = await Promise.all(calls.map((call) => dispatcher.dispatch(call)));

      expect(results.map((result) => result.toolCallId)).toEqual(calls.map((call) => call.toolCallId));
      expect(results.every((result) => result.status === "success")).toBe(true);
      expect(results[0].content[0]).toMatchObject({ type: "text" });
      expect(String((results[0].content[0] as { text: string }).text)).toContain("line one");
      expect(String((results[1].content[0] as { text: string }).text)).toContain("alpha");
      expect(results.slice(2, 5).map((result) => result.meta?.changedPaths)).toEqual([
        ["made-1.txt"],
        ["made-2.txt"],
        ["made-3.txt"],
      ]);
      observed.concurrentDispatches = results.length;
      observed.dispatchSuccesses = results.filter((result) => result.status === "success").length;
    } finally {
      removeWorkspace(workspaceRoot);
    }
  });
});

class FaultyArchiveStore extends MemoryStore {
  override async writeArchive(): Promise<{ recordCount: number }> {
    throw contextError(DataCode.CompactArchiveRequired, "archive disk is full");
  }
}

describe("归档失败", () => {
  it("归档写不进去时压缩失败，且日志与提交点保持原样", async () => {
    const store = new FaultyArchiveStore();
    const log = seedCompactLog(store);
    const before = structuredClone(log.entries);
    const recordsBefore = store.records.length;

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
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.error.code).toBe(DataCode.CompactArchiveRequired);
    expect(log.entries).toEqual(before);
    expect(store.records).toHaveLength(recordsBefore);
    observed.archiveFailureCode = String(result.error.code);
    observed.recordsBeforeArchiveFailure = recordsBefore;
    observed.recordsAfterArchiveFailure = store.records.length;
  });
});

describe("长命令超时", () => {
  it.skipIf(!isShellAvailable())("前台超时把命令杀掉并报 BashTimedOut", async () => {
    const workspaceRoot = createWorkspace("orchestration-bash");
    try {
      const outcome = await executeBash(
        { command: 'node -e "setTimeout(() => process.exit(0), 1200)"' },
        { workspaceRoot },
        { foregroundMs: 300 },
      );

      expect(outcome.status).toBe("error");
      expect(outcome.code).toBe(DataCode.BashTimedOut);
      observed.timedOutShells = 1;
    } finally {
      // 进程树没被杀干净时这里会因目录句柄未释放而失败，等于顺带验证了回收。
      removeWorkspace(workspaceRoot);
    }
  }, 20_000);

  it.skipIf(!isShellAvailable())("后台命令的退出码写进日志并由 await_event 交回", async () => {
    const workspaceRoot = createWorkspace("orchestration-bash-background");
    try {
      const started = await executeBash(
        { command: 'node -e "setTimeout(() => process.exit(0), 600)"', background: true },
        { workspaceRoot },
      );
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error("expected ok result");
      const meta = (started.message as ToolResult).meta ?? {};
      const logPath = String(meta["logPath"]);
      expect(logPath).toContain(join(".swarmflow", "shells"));
      expect(existsSync(logPath)).toBe(true);

      const awaited = await executeAwaitEvent({ target: String(meta["shellId"]) }, { workspaceRoot });
      expect(awaited.ok).toBe(true);

      const log = readFileSync(logPath, "utf8");
      expect(log).toContain("Exit Code: 0");
      observed.orphanShells = log.includes("Exit Code:") ? 0 : 1;
      // 等 shell 进程彻底收尾，避免 Windows 上目录句柄尚未释放导致清理失败。
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      removeWorkspace(workspaceRoot);
    }
  }, 20_000);
});

afterAll(() => {
  writeSuiteReport("orchestration", {
    title: "编排稳定性",
    metrics: {
      concurrentCompactions: observed.concurrentCompactions,
      committedCompactions: observed.committedCompactions,
      rejectedCompactions: observed.rejectedCompactions,
      concurrentAppends: observed.concurrentAppends,
      persistedRecords: observed.persistedRecords,
      concurrentDispatches: observed.concurrentDispatches,
      dispatchSuccesses: observed.dispatchSuccesses,
      archiveFailureCode: observed.archiveFailureCode,
      recordsAfterArchiveFailure: observed.recordsAfterArchiveFailure,
      timedOutShells: observed.timedOutShells,
      orphanShells: observed.orphanShells,
    },
    gates: [
      checkEqual("单次提交（并发压缩）", observed.committedCompactions, 1),
      checkEqual("并发拒绝数", observed.rejectedCompactions, 7),
      checkEqual("并发日志写入条数", observed.persistedRecords, observed.concurrentAppends),
      checkEqual("并发工具调用成功数", observed.dispatchSuccesses, observed.concurrentDispatches),
      checkEqual("归档失败无副作用", observed.recordsAfterArchiveFailure, observed.recordsBeforeArchiveFailure),
      checkEqual("超时进程已回收（无孤儿）", observed.orphanShells, 0),
    ],
  });
});
