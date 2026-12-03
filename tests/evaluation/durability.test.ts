// 持久化与可重放性：日志只追加、rewind 写 truncate、回放/投影幂等、压缩物证可复原。
// 这些是「重启后还能不能接着干」的前提，属于工程上必须锁住的不变量。
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CompactFlow } from "../../src/context/compact/flow.js";
import {
  createAssistantText,
  createSystemPrompt,
  createTokenUpdate,
  createUserMessage,
} from "../../src/context/entry/factories.js";
import type { LogEntry } from "../../src/context/entry/types.js";
import { JsonlContextLog } from "../../src/context/log.js";
import { ContextManager } from "../../src/context/manager.js";
import { projectToApiMessages } from "../../src/context/projection/api.js";
import { JsonlContextStore, readLogLines } from "../../src/context/storage/jsonl.js";
import type { JsonlRecord } from "../../src/context/storage/types.js";
import { createWorkspace, removeWorkspace } from "./harness/workspace.js";

const VALID_CONTINUATION = "The user is verifying compaction behavior. ".repeat(10).slice(0, 250);

async function readRecords(store: JsonlContextStore): Promise<JsonlRecord[]> {
  const lines = await readLogLines(store.logPath);
  return lines
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as JsonlRecord);
}

function makeManager(): ContextManager {
  return new ContextManager({
    getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
    getBudgetPercent: () => 100,
  });
}

describe("持久化与可重放", () => {
  it("rewind 只截断视图并追加 truncate，原始记录不被物理删除", async () => {
    const root = createWorkspace("durability-rewind");
    try {
      const store = new JsonlContextStore(root);
      const log = new JsonlContextLog(store);
      log.appendMany([
        createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow."),
        createUserMessage(log.ids.next("user_message"), 1, "first question"),
        createAssistantText(log.ids.next("assistant_text"), 1, 1, "first answer"),
        createUserMessage(log.ids.next("user_message"), 2, "second question"),
        createAssistantText(log.ids.next("assistant_text"), 2, 1, "second answer"),
      ]);
      await log.flush();

      log.rewind("user-002");
      await log.flush();

      expect(log.entries.map((entry) => entry.id)).toEqual([
        "sys-001",
        "user-001",
        "asst-001",
        "user-002",
      ]);

      const records = await readRecords(store);
      expect(records.map((record) => record.op)).toEqual([
        "upsert",
        "upsert",
        "upsert",
        "upsert",
        "upsert",
        "truncate",
      ]);
      // 被截断的条目仍在日志里（只追加模型），只是回放时不再可见。
      const upsertIds = records
        .filter((record) => record.op === "upsert")
        .map((record) => (record.op === "upsert" ? record.entry.id : ""));
      expect(upsertIds).toContain("asst-002");

      const replayed: string[] = [];
      for await (const entry of store.readAll()) replayed.push(entry.id);
      expect(replayed).toEqual(["sys-001", "user-001", "asst-001", "user-002"]);
    } finally {
      removeWorkspace(root);
    }
  });

  it("回放与投影都是幂等的，重新加载后的视图与内存态一致", async () => {
    const root = createWorkspace("durability-replay");
    try {
      const store = new JsonlContextStore(root);
      const log = new JsonlContextLog(store);
      log.appendMany([
        createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow."),
        createUserMessage(log.ids.next("user_message"), 1, "read src/app.ts"),
        createAssistantText(log.ids.next("assistant_text"), 1, 1, "reading"),
      ]);
      await log.flush();

      const firstPass: string[] = [];
      for await (const entry of store.readAll()) firstPass.push(entry.id);
      const secondPass: string[] = [];
      for await (const entry of store.readAll()) secondPass.push(entry.id);
      expect(secondPass).toEqual(firstPass);

      const reloaded: LogEntry[] = [];
      for await (const entry of store.readAll()) reloaded.push(entry);
      const reloadedLog = new JsonlContextLog(store);
      reloadedLog.replace({ entries: reloaded });
      expect(reloadedLog.entries).toEqual(log.entries);

      const before = projectToApiMessages(log.entries);
      const after = projectToApiMessages(log.entries);
      expect(after.messages).toEqual(before.messages);
      expect(after.stablePrefixEnd).toBe(before.stablePrefixEnd);
      expect(projectToApiMessages(reloadedLog.entries).messages).toEqual(before.messages);
    } finally {
      removeWorkspace(root);
    }
  });

  it("压缩提交留下可复原的物证：归档文件、索引、checkpoint，且原条目仍在日志中", async () => {
    const root = createWorkspace("durability-compact");
    try {
      const store = new JsonlContextStore(root);
      const log = new JsonlContextLog(store);
      const seed = [
        createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow."),
        createUserMessage(log.ids.next("user_message"), 1, "first question"),
        createAssistantText(log.ids.next("assistant_text"), 1, 1, "first answer"),
        createUserMessage(log.ids.next("user_message"), 2, "second question"),
        createAssistantText(log.ids.next("assistant_text"), 2, 1, "second answer"),
        createUserMessage(log.ids.next("user_message"), 3, "third question"),
        createTokenUpdate(log.ids.next("token_update"), 3, {
          inputTokens: 900,
          outputTokens: 120,
          source: "estimate",
        }),
      ];
      log.appendMany(seed);
      await log.flush();

      const flow = new CompactFlow({
        log,
        store,
        manager: makeManager(),
        preserveRecentMessages: 2,
        // 本用例关心的是物证与可重放，夹具正文远小于 manual 的最小压缩量门槛。
        thresholds: { minRangeChars: 0 },
        summarize: async (request) => ({
          summaries: request.ranges.map((range, index) => ({
            rangeIndex: index,
            text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
          })),
          continuation: VALID_CONTINUATION,
        }),
      });
      const result = await flow.run("manual");
      expect(result.status).toBe("committed");
      if (result.status !== "committed") throw new Error("expected commit");

      const archivePath = join(root, "archive", `${result.checkpointId}.jsonl`);
      const archiveIds = readFileSync(archivePath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => (JSON.parse(line) as { id: string }).id);
      const archivedIds = log.entries.filter((entry) => entry.archived === true).map((entry) => entry.id);
      expect(archiveIds).toEqual(archivedIds);

      const records = await readRecords(store);
      expect(records.at(-1)?.op).toBe("checkpoint");
      const seedUpserts = records.filter(
        (record) => record.op === "upsert" && seed.some((entry) => entry.id === record.entry.id),
      );
      expect(seedUpserts).toHaveLength(seed.length);

      const checkpoints = await store.readCheckpoints();
      expect(checkpoints.map((checkpoint) => checkpoint.checkpointId)).toEqual([result.checkpointId]);
      expect(checkpoints[0].archiveFile).toBe(`${result.checkpointId}.jsonl`);
    } finally {
      removeWorkspace(root);
    }
  });

  it("记录序号严格递增且不重复，重启后 msgRef 不重编号", async () => {
    const root = createWorkspace("durability-refs");
    try {
      const store = new JsonlContextStore(root);
      const log = new JsonlContextLog(store);
      log.appendMany([
        createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow."),
        createUserMessage(log.ids.next("user_message"), 1, "first question"),
        createAssistantText(log.ids.next("assistant_text"), 1, 1, "first answer"),
        createUserMessage(log.ids.next("user_message"), 2, "second question"),
        createTokenUpdate(log.ids.next("token_update"), 2, {
          inputTokens: 900,
          outputTokens: 120,
          source: "estimate",
        }),
      ]);
      await log.flush();

      const seqs = (await readRecords(store)).map((record) => record.seq);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => index + 1));

      const refsBefore = new Map<string, string>();
      for (const entry of log.entries) {
        const ref = entry.meta?.["msgRef"];
        if (typeof ref === "string") refsBefore.set(entry.id, ref);
      }
      expect(refsBefore.size).toBeGreaterThan(0);
      const refBefore = (id: string): string => {
        const value = refsBefore.get(id);
        if (value === undefined) throw new Error(`missing ref for ${id}`);
        return value;
      };

      const reloadedEntries: LogEntry[] = [];
      for await (const entry of store.readAll()) reloadedEntries.push(entry);
      const reloaded = new JsonlContextLog(store);
      reloaded.replace({ entries: reloadedEntries });
      for (const entry of reloaded.entries) {
        const ref = entry.meta?.["msgRef"];
        if (typeof ref === "string") expect(refBefore(entry.id)).toBe(ref);
      }

      const nextRef = reloaded.refs.next();
      const maxBefore = Math.max(
        ...[...refsBefore.values()].map((ref) => Number(ref.replace(/^m/, ""))),
      );
      expect(Number(nextRef.replace(/^m/, ""))).toBeGreaterThan(maxBefore);
    } finally {
      removeWorkspace(root);
    }
  });
});

describe("压缩与并发追加共存", () => {
  it("压缩进行中到达的新轮次不会被卷进本次归档", async () => {
    const root = createWorkspace("durability-inflight");
    try {
      const store = new JsonlContextStore(root);
      const log = new JsonlContextLog(store);
      log.appendMany([
        createSystemPrompt(log.ids.next("system_prompt"), "You are SwarmFlow."),
        createUserMessage(log.ids.next("user_message"), 1, "first question"),
        createAssistantText(log.ids.next("assistant_text"), 1, 1, "first answer"),
        createUserMessage(log.ids.next("user_message"), 2, "second question"),
        createAssistantText(log.ids.next("assistant_text"), 2, 1, "second answer"),
        createUserMessage(log.ids.next("user_message"), 3, "third question"),
        createTokenUpdate(log.ids.next("token_update"), 3, {
          inputTokens: 900,
          outputTokens: 120,
          source: "estimate",
        }),
      ]);
      await log.flush();

      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const flow = new CompactFlow({
        log,
        store,
        manager: makeManager(),
        preserveRecentMessages: 1,
        // 同上：夹具正文远小于 manual 的最小压缩量门槛。
        thresholds: { minRangeChars: 0 },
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

      const pending = flow.run("manual");
      await new Promise((resolve) => setTimeout(resolve, 10));
      // 压缩在等摘要时，用户发了新消息：它不能进入这次归档。
      log.appendMany([
        createUserMessage(log.ids.next("user_message"), 4, "fourth question"),
        createTokenUpdate(log.ids.next("token_update"), 4, {
          inputTokens: 1000,
          outputTokens: 80,
          source: "estimate",
        }),
      ]);
      release();
      const result = await pending;
      expect(result.status).toBe("committed");
      if (result.status !== "committed") throw new Error("expected commit");

      const archivePath = join(root, "archive", `${result.checkpointId}.jsonl`);
      const archived = readFileSync(archivePath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => (JSON.parse(line) as { id: string }).id);
      expect(archived).not.toContain("user-004");
      expect(log.entries.find((entry) => entry.id === "user-004")?.archived).toBeUndefined();
    } finally {
      removeWorkspace(root);
    }
  });
});
