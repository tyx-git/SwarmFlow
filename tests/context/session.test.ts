import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createAssistantText,
  createSystemPrompt,
  createTokenUpdate,
  createToolCall,
  createToolResult,
  createUserMessage,
} from "../../src/context/entry/factories.js";
import { CompactFlow } from "../../src/context/compact/flow.js";
import type { SummarizeFn, SummarizeRequest, SummarizeResult } from "../../src/context/compact/types.js";
import { JsonlContextLog } from "../../src/context/log.js";
import { ContextManager, type ContextManagerDeps } from "../../src/context/manager.js";
import { projectToApiMessages } from "../../src/context/projection/api.js";
import { TRUNCATION_MARKER } from "../../src/context/projection/truncate.js";
import { ContextSession, defaultContextDirectory } from "../../src/context/session.js";
import { MemoryStore } from "./helpers.js";
import { DataCode } from "../../src/error/base.js";

const summarize: SummarizeFn = async (request: SummarizeRequest): Promise<SummarizeResult> => ({
  summaries: request.ranges.map((range, index) => ({
    rangeIndex: index,
    text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
    topic: "seed",
  })),
  continuation: "The user is verifying compaction behavior. ".repeat(10).slice(0, 250),
});

const budget: ContextManagerDeps = {
  getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
  getBudgetPercent: () => 100,
};

function seed(log: JsonlContextLog): void {
  log.append(createSystemPrompt("sys-001", "You are helpful."));
  log.append(createUserMessage("user-001", 1, "first question"));
  log.append(createAssistantText("asst-001", 1, 1, "first answer"));
  log.append(createUserMessage("user-002", 2, "second question"));
  log.append(createAssistantText("asst-002", 2, 1, "second answer"));
  log.append(createUserMessage("user-003", 3, "current question"));
  log.append(createTokenUpdate("tok-001", 3, { inputTokens: 900, outputTokens: 120, source: "usage" }));
}

// 先跑一次真实压缩，让存储里留下 archive + marker/context/summary + checkpoint。
async function seedCompacted(): Promise<MemoryStore> {
  const store = new MemoryStore();
  const log = new JsonlContextLog(store);
  seed(log);
  const flow = new CompactFlow({
    log,
    store,
    manager: new ContextManager(budget),
    summarize,
    preserveRecentMessages: 2,
    // 夹具正文远小于 manual 的最小压缩量门槛，这里显式关掉；门槛本身由 compact.test.ts 覆盖。
    thresholds: { minRangeChars: 0 },
  });
  const result = await flow.run("manual");
  expect(result.status).toBe("committed");
  return store;
}

function open(store: MemoryStore, sessionId?: string): ContextSession {
  return new ContextSession({ directory: "s1", sessionId, summarize, budget, store });
}

describe("ContextSession.load", () => {
  it("完整日志装载：checkpoint 全部保留、条目原样重放", async () => {
    const store = await seedCompacted();
    const session = open(store);

    const result = await session.load();

    expect(result.checkpoints.map((checkpoint) => checkpoint.checkpointId)).toEqual(["cp-001"]);
    expect(result.discarded).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.entries.map((entry) => entry.id)).toEqual([
      "sys-001",
      "user-001",
      "asst-001",
      "user-002",
      "asst-002",
      "user-003",
      "tok-001",
      "cm-001",
      "cc-001",
      "sum-001",
    ]);
    expect(result.entries.find((entry) => entry.id === "user-001")?.archived).toBe(true);
    expect(result.lastSeq).toBeGreaterThan(0);

    // 装载后的投影与压缩提交后一致：system → compact_context → summary → 窗口内条目。
    const { messages } = projectToApiMessages(session.log.entries);
    expect(messages[0]?.["role"]).toBe("system");
    expect(messages[1]?.["role"]).toBe("assistant");
    expect(String(messages[2]?.["content"])).toContain("summary of 3 entries");
    expect(JSON.stringify(messages)).not.toContain("first question");
  });

  it("归档缺失：丢弃 checkpoint、摘要把原文让回来", async () => {
    const store = await seedCompacted();
    store.archives.length = 0;
    const session = open(store);

    const result = await session.load();

    expect(result.discarded).toEqual([
      { checkpointId: "cp-001", reason: "archive_missing", restoredEntries: 3 },
    ]);
    expect(result.checkpoints).toEqual([]);
    expect(session.log.get("cm-001")?.discarded).toBe(true);
    expect(session.log.get("cc-001")?.discarded).toBe(true);
    expect(session.log.get("sum-001")?.discarded).toBe(true);
    // 被折叠的原文重新参与投影，摘要与 compact_context 不再出现。
    expect(session.log.get("user-001")?.archived).toBe(false);
    const { messages } = projectToApiMessages(session.log.entries);
    expect(JSON.stringify(messages)).toContain("first question");
    expect(JSON.stringify(messages)).not.toContain("summary of 3 entries");
  });

  it("compact_context 缺失：按 marker_missing 丢弃并修复", async () => {
    const store = await seedCompacted();
    store.records = store.records.filter(
      (record) => !(record.op === "upsert" && record.entry.id === "cc-001"),
    );
    const session = open(store);

    const result = await session.load();

    expect(result.discarded).toEqual([
      { checkpointId: "cp-001", reason: "marker_missing", restoredEntries: 3 },
    ]);
    expect(session.log.get("sum-001")?.discarded).toBe(true);
    expect(session.log.get("user-001")?.archived).toBe(false);
    const { messages } = projectToApiMessages(session.log.entries);
    expect(JSON.stringify(messages)).toContain("first answer");
  });

  it("修复只追加记录：重载幂等，不再重复报丢弃", async () => {
    const store = await seedCompacted();
    store.archives.length = 0;
    const first = open(store);
    await first.load();
    await first.flush();

    const second = open(store);
    const result = await second.load();

    expect(result.discarded).toEqual([]);
    expect(result.checkpoints).toEqual([]);
    expect(second.log.get("user-001")?.archived).toBe(false);
    expect(second.log.get("sum-001")?.discarded).toBe(true);
  });

  it("同一 checkpointId 出现两次：拒绝装载而不是猜哪份权威", async () => {
    const store = await seedCompacted();
    const checkpointRecord = store.records.find(
      (record): record is Extract<typeof record, { op: "checkpoint" }> => record.op === "checkpoint",
    );
    expect(checkpointRecord).toBeDefined();
    store.records.push({ ...checkpointRecord!, seq: 999 });

    const session = open(store);
    await expect(session.load()).rejects.toMatchObject({
      code: DataCode.ContextCheckpointMismatch,
    });
  });

  it("孤儿折叠：没有提交点的 marker/context/summary 全部丢弃，原文回到窗口", async () => {
    const store = await seedCompacted();
    store.records = store.records.filter((record) => record.op !== "checkpoint");
    const session = open(store);

    const result = await session.load();

    expect(result.checkpoints).toEqual([]);
    expect(result.discarded).toEqual([
      { checkpointId: "cp-001", reason: "checkpoint_missing", restoredEntries: 3 },
    ]);
    expect(result.warnings).toEqual([]);
    expect(session.log.get("cm-001")?.discarded).toBe(true);
    expect(session.log.get("cc-001")?.discarded).toBe(true);
    expect(session.log.get("sum-001")?.discarded).toBe(true);
    expect(session.log.get("user-001")?.archived).toBe(false);
    const { messages } = projectToApiMessages(session.log.entries);
    expect(JSON.stringify(messages)).toContain("first question");
    expect(JSON.stringify(messages)).not.toContain("summary of 3 entries");
  });

  it("孤儿 marker：没有配套折叠时按告警丢弃", async () => {
    const store = await seedCompacted();
    store.records = store.records.filter((record) => {
      if (record.op === "checkpoint") return false;
      if (record.op !== "upsert") return true;
      return record.entry.id !== "cc-001" && record.entry.id !== "sum-001";
    });
    const session = open(store);

    const result = await session.load();

    expect(result.discarded).toEqual([]);
    expect(result.warnings).toEqual(["dropped compact_marker cm-001 without a checkpoint"]);
    expect(session.log.get("cm-001")?.discarded).toBe(true);
    expect(session.log.get("user-001")?.archived).toBe(false);
    expect(JSON.stringify(projectToApiMessages(session.log.entries).messages)).toContain("first question");
  });

  it("孤儿丢弃后重载幂等，再次压缩重新分配 cp-001 并正常提交", async () => {
    const store = await seedCompacted();
    store.records = store.records.filter((record) => record.op !== "checkpoint");
    const first = open(store);
    await first.load();
    await first.flush();

    const second = new ContextSession({
      directory: "s1",
      summarize,
      budget,
      store,
      preserveRecentMessages: 2,
      thresholds: { minRangeChars: 0 },
    });
    const reloaded = await second.load();
    expect(reloaded.discarded).toEqual([]);
    expect(second.log.get("cm-001")?.discarded).toBe(true);

    const result = await second.compact();

    expect(result).toMatchObject({ status: "committed", checkpointId: "cp-001" });
    expect(store.records.filter((record) => record.op === "checkpoint")).toHaveLength(1);
  });
});

describe("ContextSession 检索与报告", () => {
  it("注入 search_context 的 provider 能命中归档条目并给出归档路径", async () => {
    const store = await seedCompacted();
    const session = open(store);
    await session.load();

    const context = session.toolContext("F:/ws");
    expect(context.workspaceRoot).toBe("F:/ws");
    const matches = await context.searchContext?.search("first question", 5);

    // 归档条目带归档路径；仍在窗口里的条目（user-003）没有归档文件。
    expect(matches?.map((match) => [match.id, match.archiveFile])).toEqual([
      ["user-001", "s1\\archive\\cp-001.jsonl"],
      ["asst-001", "s1\\archive\\cp-001.jsonl"],
      ["user-002", "s1\\archive\\cp-001.jsonl"],
      ["user-003", undefined],
    ]);
  });

  it("report 报出预算、活跃块与最后 checkpoint", async () => {
    const store = await seedCompacted();
    const session = open(store);
    await session.load();

    const report = session.report();

    expect(report).toMatchObject({
      totalTokens: 1020,
      tokenSource: "usage",
      budget: 800,
      logEntries: 10,
      lastCheckpointId: "cp-001",
    });
    expect(report.activeBlocks).toEqual([{ checkpointId: "cp-001", coveredEntries: 3 }]);
  });

  it("多次压缩后 report 报的是最后一次提交，而不是仍可见的最旧摘要所在块", async () => {
    const store = await seedCompacted();
    // 再压一轮：新 checkpoint 覆盖上一轮的摘要，旧摘要随之不可见。
    const log = new JsonlContextLog(store);
    log.replace({ entries: store.materialize(), lastSeq: 20 });
    const flow = new CompactFlow({
      log,
      store,
      manager: new ContextManager(budget),
      summarize,
      preserveRecentMessages: 1,
      // 同上：夹具正文远小于 manual 门槛。
      thresholds: { minRangeChars: 0 },
    });
    log.append(createUserMessage("user-004", 4, "another question"));
    log.append(createAssistantText("asst-004", 4, 1, "another answer"));
    log.append(createTokenUpdate("tok-002", 4, { inputTokens: 900, outputTokens: 120, source: "usage" }));
    const second = await flow.run("manual");
    expect(second.status).toBe("committed");
    await log.flush();

    const session = open(store);
    await session.load();
    expect(session.report().lastCheckpointId).toBe("cp-002");
  });

  it("writeMeta 落盘计数器快照，供排障而不参与恢复", async () => {
    const store = await seedCompacted();
    const session = new ContextSession({
      directory: "s1",
      sessionId: "sess-42",
      summarize,
      budget,
      store,
    });
    await session.load();
    await session.writeMeta();

    expect(store.meta).toMatchObject({
      version: 1,
      sessionId: "sess-42",
      lastCheckpointId: "cp-001",
    });
    // 6 条原始可投影条目 + 1 条摘要 + 1 条 compact_context 都消耗了 msgRef。
    expect(store.meta?.counters.entry["user"]).toBe(3);
    expect(store.meta?.counters.ref).toBe(8);
    expect(store.meta?.lastSeq).toBeGreaterThan(0);

    // meta 只是诊断缓存：读不到也不影响装载。
    store.meta = null;
    const reloaded = open(store, "sess-42");
    const result = await reloaded.load();
    expect(result.discarded).toEqual([]);
    expect(result.entries).toHaveLength(10);
  });
});

describe("ContextSession.project", () => {
  // 用量 900+120=1020 已越过紧急带（800*0.95=760），超长 tool_result 应被裁剪。
  const LONG_OUTPUT = "x".repeat(20_000);

  async function seedLongOutput(): Promise<MemoryStore> {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createSystemPrompt("sys-001", "You are helpful."));
    log.append(createUserMessage("user-001", 1, "read the big file"));
    log.append(createAssistantText("asst-001", 1, 1, "reading"));
    log.append(createToolCall("tc-001", 1, 1, { id: "call-1", name: "read_file", arguments: { path: "big.txt" } }));
    log.append(createToolResult("tr-001", 1, 1, { toolCallId: "call-1", toolName: "read_file", content: LONG_OUTPUT }));
    log.append(createAssistantText("asst-002", 1, 2, "done"));
    log.append(createUserMessage("user-002", 2, "next question"));
    log.append(createAssistantText("asst-003", 2, 1, "next answer"));
    log.append(createUserMessage("user-003", 3, "third question"));
    log.append(createAssistantText("asst-004", 3, 1, "third answer"));
    log.append(createUserMessage("user-004", 4, "current question"));
    log.append(createTokenUpdate("tok-001", 4, { inputTokens: 900, outputTokens: 120, source: "usage" }));
    await log.flush();
    return store;
  }

  it("紧急带裁剪超长 tool_result，日志与归档保持原文", async () => {
    const store = await seedLongOutput();
    const session = open(store);
    await session.load();

    const kept = session.project({ truncate: false });
    const truncated = session.project();

    expect(truncated.truncatedCount).toBe(1);
    expect(truncated.savedTokens).toBeGreaterThan(0);
    expect(truncated.estimatedTokens).toBeLessThan(kept.estimatedTokens);

    const keptResult = kept.messages.find((message) => message["role"] === "tool_result");
    const truncatedResult = truncated.messages.find((message) => message["role"] === "tool_result");
    expect(keptResult?.["content"]).toBe(LONG_OUTPUT);
    expect((truncatedResult?.["content"] as string).includes(TRUNCATION_MARKER)).toBe(true);

    // 裁剪只作用于出站投影：日志里仍是原文，检索得到的历史不受影响。
    expect(session.log.get("tr-001")?.content).toMatchObject({ content: LONG_OUTPUT });
  });

  it("未进紧急带时不做裁剪", async () => {
    const store = await seedLongOutput();
    const session = open(store);
    await session.load();

    const projection = session.project({ totalTokens: 500 });

    expect(projection.truncatedCount).toBe(0);
    expect(projection.savedTokens).toBe(0);
  });
});

describe("ContextSession 隔离与用量", () => {
  it("sessionId 不能穿出 sessions 目录", () => {
    expect(() => defaultContextDirectory("../../evil")).toThrow(/ContextSessionInvalid|Invalid session id/i);
    expect(() => defaultContextDirectory("a/b")).toThrow(/Invalid session id/i);
    expect(() => defaultContextDirectory("")).toThrow(/Invalid session id/i);
    expect(() => defaultContextDirectory("C:\\abs")).toThrow(/Invalid session id/i);

    expect(defaultContextDirectory("sess-2024.12_04").endsWith(join("sessions", "sess-2024.12_04", "context"))).toBe(
      true,
    );
  });

  it("首次装载写入归属标记，异会话打开同一目录直接失败", async () => {
    const store = new MemoryStore();
    await open(store, "sess-1").load();

    expect(store.session).toMatchObject({ version: 1, sessionId: "sess-1" });
    // 同会话重开是正常路径。
    await expect(open(store, "sess-1").load()).resolves.toMatchObject({ discarded: [] });

    const other = open(store, "sess-2");
    await expect(other.load()).rejects.toMatchObject({ code: DataCode.ContextSessionMismatch });
  });

  it("recordUsage 写入 token_update，报告直接反映用量", async () => {
    const store = new MemoryStore();
    const session = open(store);
    await session.load();
    session.log.append(createUserMessage("user-001", 3, "question"));

    session.recordUsage({ inputTokens: 900, outputTokens: 120 });

    const report = session.report();
    expect(report.totalTokens).toBe(1020);
    expect(report.tokenSource).toBe("usage");
    expect(session.log.get("tok-001")?.content).toMatchObject({
      inputTokens: 900,
      outputTokens: 120,
      source: "usage",
    });
    // 归属到当前 turn，才能被分带判定与压缩记账一致地看到。
    expect(session.log.get("tok-001")?.turnIndex).toBe(3);
  });

  it("压缩提交后自动补一条估算用量，分带判定不会立刻又判进高压带", async () => {
    const store = new MemoryStore();
    const session = new ContextSession({
      directory: "s1",
      summarize,
      budget,
      store,
      // 夹具只有 5 条可折叠条目；默认保留 20 条会让它一条候选都没有。
      preserveRecentMessages: 2,
      // 夹具正文远小于 manual 的最小压缩量门槛；门槛本身由 compact-batch 覆盖。
      thresholds: { minRangeChars: 0 },
    });
    await session.load();
    seed(session.log);

    const result = await session.compact("manual");

    expect(result.status).toBe("committed");
    const postTokens = result.status === "committed" ? result.postTokens : -1;
    const report = session.report();
    expect(report.tokenSource).toBe("estimate");
    expect(report.totalTokens).toBe(postTokens);
    // 旧样本仍然在日志里：补的是新一轮，不是改写历史。
    expect(session.log.entries.filter((entry) => entry.type === "token_update")).toHaveLength(2);
  });
});
