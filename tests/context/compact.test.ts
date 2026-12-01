import { describe, expect, it } from "vitest";

import {
  createAssistantText,
  createSystemPrompt,
  createTokenUpdate,
  createUserMessage,
} from "../../src/context/entry/factories.js";
import { CompactFlow } from "../../src/context/compact/flow.js";
import type {
  CompactThresholds,
  SummarizeFn,
  SummarizeRequest,
  SummarizeResult,
} from "../../src/context/compact/types.js";
import { JsonlContextLog } from "../../src/context/log.js";
import { ContextManager } from "../../src/context/manager.js";
import { projectToApiMessages } from "../../src/context/projection/api.js";
import { MemoryStore } from "./helpers.js";

const summarize: SummarizeFn = async (request: SummarizeRequest): Promise<SummarizeResult> => ({
  summaries: request.ranges.map((range, index) => ({
    rangeIndex: index,
    text: `summary of ${range.entryIds.length} entries`,
    topic: "seed",
  })),
  continuation: "The user is verifying compaction behavior. ".repeat(10).slice(0, 250),
});

function seed(
  log: JsonlContextLog,
  usage: { inputTokens?: number; outputTokens?: number } = {},
): void {
  log.append(createSystemPrompt("sys-001", "You are helpful."));
  log.append(createUserMessage("user-001", 1, "first question"));
  log.append(createAssistantText("asst-001", 1, 1, "first answer"));
  log.append(createUserMessage("user-002", 2, "second question"));
  log.append(createAssistantText("asst-002", 2, 1, "second answer"));
  log.append(createUserMessage("user-003", 3, "current question"));
  log.append(createTokenUpdate("tok-001", 3, {
    inputTokens: usage.inputTokens ?? 900,
    outputTokens: usage.outputTokens ?? 120,
    source: "usage",
  }));
}

function makeFlow(options: {
  preserveRecentMessages?: number;
  thresholds?: Partial<CompactThresholds>;
  summarize?: SummarizeFn;
  usage?: { inputTokens?: number; outputTokens?: number };
} = {}): {
  store: MemoryStore;
  log: JsonlContextLog;
  flow: CompactFlow;
} {
  const store = new MemoryStore();
  const log = new JsonlContextLog(store);
  seed(log, options.usage);
  const manager = new ContextManager({
    getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
    getBudgetPercent: () => 100,
  });
  const flow = new CompactFlow({
    log,
    store,
    manager,
    summarize: options.summarize ?? summarize,
    preserveRecentMessages: options.preserveRecentMessages ?? 2,
    thresholds: options.thresholds,
  });
  return { store, log, flow };
}

describe("CompactFlow", () => {
  it("手动压缩提交：归档、marker/compact_context/summary、checkpoint 最后一条", async () => {
    const { store, log, flow } = makeFlow();
    const result = await flow.run("manual");

    expect(result).toMatchObject({
      status: "committed",
      checkpointId: "cp-001",
      compactIndex: 1,
      coveredEntries: 3,
      summaryEntries: 1,
    });

    expect(store.archives).toHaveLength(1);
    expect(store.archives[0]?.checkpointId).toBe("cp-001");
    expect(store.archives[0]?.entries.map((entry) => entry.id)).toEqual([
      "user-001",
      "asst-001",
      "user-002",
    ]);
    expect(store.records.at(-1)?.op).toBe("checkpoint");

    expect(log.entries.slice(-3).map((entry) => entry.id)).toEqual([
      "cm-001",
      "cc-001",
      "sum-001",
    ]);
    const summary = log.get("sum-001");
    expect(summary?.type).toBe("summary");
    expect(summary?.content).toMatchObject({ summaryDepth: 1 });
    expect([...(summary?.content as { coveredEntryIds: string[] }).coveredEntryIds].sort()).toEqual([
      "asst-001",
      "user-001",
      "user-002",
    ]);
  });

  it("提交后投影：system 之后是 compact_context 与 summary", async () => {
    const { log, flow } = makeFlow();
    await flow.run("manual");

    const { messages } = projectToApiMessages(log.entries);
    expect(messages[0]?.["role"]).toBe("system");
    expect(messages[1]?.["role"]).toBe("assistant");
    expect(messages[2]?.["role"]).toBe("assistant");
    expect(String(messages[2]?.["content"])).toContain("summary of 3 entries");
  });

  it("continuation 太短时失败且不提交", async () => {
    const { store, flow } = makeFlow({
      summarize: async (request) => ({
        summaries: request.ranges.map((_range, index) => ({
          rangeIndex: index,
          text: "short",
        })),
        continuation: "too short",
      }),
    });

    const result = await flow.run("manual");
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.code).toBe("E_COMPACT_CONTINUATION_INVALID");
    }
    expect(store.archives).toHaveLength(0);
    expect(store.records.some((record) => record.op === "checkpoint")).toBe(false);
  });

  it("auto 低于触发阈值时跳过", async () => {
    const { flow } = makeFlow({ usage: { inputTokens: 100, outputTokens: 20 } });
    expect(await flow.run("auto")).toEqual({ status: "skipped", reason: "below_threshold" });
  });

  it("没有可压缩候选时跳过", async () => {
    const { flow } = makeFlow({ preserveRecentMessages: 10 });
    expect(await flow.run("manual")).toEqual({ status: "skipped", reason: "no_candidates" });
  });

  it("同 turn 的 auto 压缩次数受限", async () => {
    const { flow } = makeFlow({ thresholds: { maxAutoPerTurn: 1 } });
    expect((await flow.run("auto")).status).toBe("committed");
    expect(await flow.run("auto")).toEqual({ status: "skipped", reason: "turn_limit" });
  });

  it("并发 run 第二次返回 already_running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated: SummarizeFn = async (request) => {
      await gate;
      return summarize(request);
    };
    const { flow } = makeFlow({ summarize: gated });

    const first = flow.run("manual");
    await Promise.resolve();
    expect(await flow.run("manual")).toEqual({ status: "skipped", reason: "already_running" });
    release();
    expect((await first).status).toBe("committed");
  });
});
