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
import { ContextEmitter } from "../../src/context/events.js";
import type { ContextEvent } from "../../src/context/events.js";
import { JsonlContextLog } from "../../src/context/log.js";
import { ContextManager } from "../../src/context/manager.js";
import { MemoryStore } from "./helpers.js";

// 45 条 user 消息 → 去掉最近 2 条仍有 43 条候选 → 按 40 条切成两个 range。
// 正文要够长，才好让 summaryCallChars 控制「一批只放一个 range」。
const LONG = "x".repeat(200);

function seedLog(log: JsonlContextLog): void {
  log.append(createSystemPrompt("sys-001", "You are helpful."));
  for (let turn = 1; turn <= 45; turn += 1) {
    log.append(createUserMessage(`user-${String(turn).padStart(3, "0")}`, turn, `${LONG} ${String(turn)}`));
    log.append(createAssistantText(`asst-${String(turn).padStart(3, "0")}`, turn, 1, "ok"));
  }
  log.append(
    createTokenUpdate("tok-001", 45, { inputTokens: 900, outputTokens: 120, source: "usage" }),
  );
}

function makeFlow(options: {
  summarize: SummarizeFn;
  thresholds?: Partial<CompactThresholds>;
  events?: ContextEmitter;
}): { store: MemoryStore; log: JsonlContextLog; flow: CompactFlow } {
  const store = new MemoryStore();
  const log = new JsonlContextLog(store);
  seedLog(log);
  const manager = new ContextManager({
    getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
    getBudgetPercent: () => 100,
  });
  const flow = new CompactFlow({
    log,
    store,
    manager,
    summarize: options.summarize,
    preserveRecentMessages: 2,
    // 夹具要考的是分批，不是最小压缩量门槛。
    thresholds: { minRangeChars: 0, ...options.thresholds },
    events: options.events,
  });
  return { store, log, flow };
}

const answer = (request: SummarizeRequest): SummarizeResult => ({
  summaries: request.ranges.map((range, index) => ({
    rangeIndex: index,
    text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
  })),
  continuation: "The user is verifying batched compaction. ".repeat(10).slice(0, 250),
});

describe("分批摘要", () => {
  it("单批正文超上限时按批调用，rangeOffset 递增且一次提交覆盖全部 range", async () => {
    const requests: SummarizeRequest[] = [];
    const { store, flow } = makeFlow({
      summarize: async (request) => {
        requests.push(request);
        return answer(request);
      },
      // 1 字符上限：每个 range 单独一批。
      thresholds: { summaryCallChars: 1 },
    });

    const result = await flow.run("manual");

    // 每个 range 单独一批：rangeOffset 从 0 递增，range.index 与之一致。
    expect(requests.map((request) => request.rangeOffset)).toEqual([0, 1, 2]);
    expect(requests.map((request) => request.ranges[0].index)).toEqual([0, 1, 2]);
    expect(result).toMatchObject({ status: "committed", summaryEntries: 3 });
    await expect(store.readCheckpoints()).resolves.toHaveLength(1);
  });

  it("只折叠拿到合格摘要的前缀，后面的 range 留在窗口里", async () => {
    const requests: SummarizeRequest[] = [];
    const { store, log, flow } = makeFlow({
      summarize: async (request) => {
        requests.push(request);
        // 第二批返回空摘要：前缀原则让折叠停在第一批之后。
        if (request.rangeOffset > 0) {
          return { summaries: [], continuation: answer(request).continuation };
        }
        return answer(request);
      },
      thresholds: { summaryCallChars: 1 },
    });

    const result = await flow.run("manual");

    expect(requests.map((request) => request.rangeOffset)).toEqual([0, 1]);
    expect(result).toMatchObject({ status: "committed", coveredEntries: 40, summaryEntries: 1 });
    const records = store.records.filter((record) => record.op === "checkpoint");
    expect(records).toHaveLength(1);
    // 第二批的条目没有被归档：它们必须仍然出现在投影里。
    const archived = log.entries.filter((entry) => entry.archived === true).map((entry) => entry.id);
    expect(archived).not.toContain("user-042");
  });

  it("maxPhaseRounds 限制摘要调用次数", async () => {
    const requests: SummarizeRequest[] = [];
    const { flow } = makeFlow({
      summarize: async (request) => {
        requests.push(request);
        return answer(request);
      },
      thresholds: { summaryCallChars: 1, maxPhaseRounds: 1 },
    });

    const result = await flow.run("manual");

    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ status: "committed", summaryEntries: 1, coveredEntries: 40 });
  });

  it("提交事件带上 postTokens", async () => {
    const events: ContextEvent[] = [];
    const emitter = new ContextEmitter();
    emitter.subscribe((event) => events.push(event));
    const { flow } = makeFlow({
      summarize: async (request) => answer(request),
      thresholds: { summaryCallChars: 1 },
      events: emitter,
    });

    const result = await flow.run("manual");

    const commit = events.find((event) => event.type === "compact_commit");
    expect(commit).toMatchObject({
      type: "compact_commit",
      postTokens: result.status === "committed" ? result.postTokens : -1,
    });
  });
});
