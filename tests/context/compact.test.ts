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
import { FailCommitMemoryStore, MemoryStore } from "./helpers.js";
import { DataCode } from "../../src/error/base.js";

const summarize: SummarizeFn = async (request: SummarizeRequest): Promise<SummarizeResult> => ({
  summaries: request.ranges.map((range, index) => ({
    rangeIndex: index,
    text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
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
  seedLog?: (log: JsonlContextLog) => void;
  store?: MemoryStore;
} = {}): {
  store: MemoryStore;
  log: JsonlContextLog;
  flow: CompactFlow;
} {
  const store = options.store ?? new MemoryStore();
  const log = new JsonlContextLog(store);
  if (options.seedLog) options.seedLog(log);
  else seed(log, options.usage);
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
    // 夹具正文远小于 manual 的最小压缩量门槛（5000 字符），默认关掉；
    // 门槛本身由「最小压缩量门槛」一组用例覆盖。
    thresholds: { minRangeChars: 0, ...options.thresholds },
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

  it("提交点写失败时日志与内存都不留半截折叠", async () => {
    const store = new FailCommitMemoryStore();
    const { log, flow } = makeFlow({ store });
    const before = structuredClone(log.entries);
    const revision = log.revision;

    const result = await flow.run("manual");

    expect(result).toMatchObject({ status: "failed" });
    expect(log.entries).toEqual(before);
    expect(log.revision).toBe(revision);
    expect(log.get("user-001")?.archived).toBeUndefined();
    // 只有种子条目落盘：marker/summary/patch/checkpoint 一条都没有。
    expect(store.records).toHaveLength(before.length);
    expect(store.records.every((record) => record.op === "upsert")).toBe(true);
    // 归档在提交前写出，失败后留下一个没有提交点的 cp-001.jsonl：下次提交复用同名并覆盖。
    expect(store.archives.map((archive) => archive.checkpointId)).toEqual(["cp-001"]);
  });

  it("提交失败后重试，只落一组折叠与一条提交点", async () => {
    const store = new FailCommitMemoryStore();
    const { log, flow } = makeFlow({ store });

    expect(await flow.run("manual")).toMatchObject({ status: "failed" });
    const retry = await flow.run("manual");

    expect(retry).toMatchObject({ status: "committed", checkpointId: "cp-001" });
    const checkpoints = store.records.filter((record) => record.op === "checkpoint");
    expect(checkpoints).toHaveLength(1);
    expect(store.records.at(-1)?.op).toBe("checkpoint");
    expect(log.entries.filter((entry) => entry.type === "compact_marker")).toHaveLength(1);
    expect(log.entries.filter((entry) => entry.type === "summary")).toHaveLength(1);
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

  it("continuation 写进 compact_context，模型能看到", async () => {
    const { log, flow } = makeFlow();
    await flow.run("manual");

    const { messages } = projectToApiMessages(log.entries);
    expect(String(messages[1]?.["content"])).toContain("The user is verifying compaction behavior.");
  });

  it("摘要的 topic 落到 meta.topic，不混进正文", async () => {
    const { log, flow } = makeFlow();
    await flow.run("manual");

    const summary = log.get("sum-001");
    expect(summary?.meta?.["topic"]).toBe("seed");
    expect(summary?.content).toMatchObject({ text: expect.not.stringContaining("seed") });
  });

  it("continuation 太短时失败且不提交", async () => {
    const { store, flow } = makeFlow({
      summarize: async (request) => ({
        summaries: request.ranges.map((range, index) => ({
          rangeIndex: index,
          // 摘要本身合法（过得了字符下限），把失败点限定在 continuation 上。
          text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
        })),
        continuation: "too short",
      }),
    });

    const result = await flow.run("manual");
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.code).toBe(DataCode.CompactContinuationInvalid);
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

  it("auto 次数只在当前 turn 计数：换 turn 后重新可用（不随会话增长）", async () => {
    const { log, flow } = makeFlow({ thresholds: { maxAutoPerTurn: 1 } });
    expect((await flow.run("auto")).status).toBe("committed");
    expect(await flow.run("auto")).toEqual({ status: "skipped", reason: "turn_limit" });

    log.append(createUserMessage("user-004", 4, "next turn"));
    log.append(createTokenUpdate("tok-002", 4, { inputTokens: 900, outputTokens: 120, source: "usage" }));
    expect((await flow.run("auto")).status).toBe("committed");
  });

  // 两极阈值：低压不压、高压看收益、紧急不看收益。budget=800。
  describe("分带阈值", () => {
    it("低压带（< 75%）不压缩", async () => {
      const { flow } = makeFlow({ usage: { inputTokens: 400, outputTokens: 100 } });
      // 500 / 800 = 62.5%
      expect(await flow.run("auto")).toEqual({ status: "skipped", reason: "below_threshold" });
    });

    it("高压带（75%..95%）回收不足时跳过，不提交零收益的压缩", async () => {
      const { store, flow } = makeFlow({
        usage: { inputTokens: 600, outputTokens: 60 },
        // 700/800 = 87.5%，落在高压带
        thresholds: { minPressureBenefitCap: 10_000 },
      });
      // 候选内容极小，回收量远不及 10000 token 的门槛
      expect(await flow.run("auto")).toEqual({ status: "skipped", reason: "low_benefit" });
      expect(store.archives).toHaveLength(0);
      expect(store.records.some((record) => record.op === "checkpoint")).toBe(false);
    });

    it("高压带收益达标时提交", async () => {
      const { flow } = makeFlow({
        // 大段正文，折叠能真正回收 token；门槛设为 0 只要求「不增反减」。
        seedLog: (log) => {
          for (let turn = 1; turn <= 3; turn += 1) {
            log.append(createUserMessage(`user-00${turn}`, turn, "x".repeat(4_000)));
            log.append(createAssistantText(`asst-00${turn}`, turn, 1, "y".repeat(4_000)));
          }
          log.append(createTokenUpdate("tok-001", 3, {
            inputTokens: 600,
            outputTokens: 60,
            source: "usage",
          }));
        },
        thresholds: { minPressureBenefitCap: 0, minPressureBenefitRatio: 0, maxAutoPerTurn: 5 },
      });
      expect((await flow.run("auto")).status).toBe("committed");
    });

    it("紧急带（>= 95%）跳过收益门槛直接压缩", async () => {
      const { flow } = makeFlow({
        // 1020/800 = 127.5%，落在紧急带；门槛设得很高也不拦
        thresholds: { minPressureBenefitCap: 1_000_000 },
      });
      expect((await flow.run("auto")).status).toBe("committed");
    });

    it("紧急带仍受 turn 上限保护，避免救不回来时无限重试", async () => {
      const { flow } = makeFlow({
        thresholds: { minPressureBenefitCap: 1_000_000, maxAutoPerTurn: 1 },
      });
      expect((await flow.run("auto")).status).toBe("committed");
      expect(await flow.run("auto")).toEqual({ status: "skipped", reason: "turn_limit" });
    });
  });

  // 对齐 billion-context 的 compress.minCompressRange：manual 压太小的正文没有意义。
  describe("最小压缩量门槛", () => {
    it("manual 正文不足门槛时跳过，且不产生归档与 checkpoint", async () => {
      const { store, flow } = makeFlow({ thresholds: { minRangeChars: 5_000 } });
      // 夹具正文只有几十字符，远低于 5000
      expect(await flow.run("manual")).toEqual({ status: "skipped", reason: "range_too_small" });
      expect(store.archives).toHaveLength(0);
      expect(store.records.some((record) => record.op === "checkpoint")).toBe(false);
    });

    it("manual 正文够门槛时照常提交", async () => {
      const { flow } = makeFlow({
        seedLog: (log) => {
          for (let turn = 1; turn <= 3; turn += 1) {
            log.append(createUserMessage(`user-00${turn}`, turn, "x".repeat(2_000)));
            log.append(createAssistantText(`asst-00${turn}`, turn, 1, "y".repeat(2_000)));
          }
          log.append(createTokenUpdate("tok-001", 3, {
            inputTokens: 900,
            outputTokens: 120,
            source: "usage",
          }));
        },
        thresholds: { minRangeChars: 5_000 },
      });
      expect((await flow.run("manual")).status).toBe("committed");
    });

    it("自动压缩不受门槛约束：紧急带正文再小也要压", async () => {
      const { flow } = makeFlow({ thresholds: { minRangeChars: 5_000 } });
      // 1020/800 = 127.5%，落在紧急带；夹具正文只有几十字符
      expect((await flow.run("auto")).status).toBe("committed");
    });
  });
});
