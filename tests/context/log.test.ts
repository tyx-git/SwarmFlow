import { describe, expect, it } from "vitest";

import { createAssistantText, createTurnStart, createUserMessage } from "../../src/context/entry/factories.js";
import { JsonlContextLog } from "../../src/context/log.js";
import type { CheckpointRecord } from "../../src/context/storage/types.js";
import { FailCommitMemoryStore, FailOnceMemoryStore, GatedMemoryStore, MemoryStore } from "./helpers.js";
import { DataCode } from "../../src/error/base.js";

const checkpoint: CheckpointRecord = {
  checkpointId: "cp-001",
  archiveFile: "cp-001.jsonl",
  archiveIndexFile: "cp-001.meta.json",
  compactIndex: 1,
  scenario: "auto",
  markerId: "cm-001",
  contextId: "§ab12§",
};

function createLog(store = new MemoryStore()): { store: MemoryStore; log: JsonlContextLog } {
  return { store, log: new JsonlContextLog(store) };
}

describe("JsonlContextLog", () => {
  it("为可投影条目分配 msgRef，并保持 entry id 顺序", () => {
    const { log } = createLog();
    log.append(createUserMessage("user-001", 1, "hi"));
    log.append(createAssistantText("asst-001", 1, 1, "yo"));
    log.append(createTurnStart("ts-001", 1));

    expect(log.get("user-001")?.meta["msgRef"]).toBe("m00001");
    expect(log.get("asst-001")?.meta["msgRef"]).toBe("m00002");
    expect(log.get("ts-001")?.meta["msgRef"]).toBeUndefined();
    expect(log.revision).toBe(3);
  });

  it("通知监听器；监听器异常隔离", () => {
    const { log } = createLog();
    const seen: number[] = [];
    const unsubscribe = log.subscribe(() => {
      seen.push(log.revision);
      throw new Error("listener boom");
    });

    expect(() => log.append(createTurnStart("ts-001", 1))).not.toThrow();
    expect(seen).toEqual([1]);
    unsubscribe();
    log.append(createTurnStart("ts-002", 1));
    expect(seen).toEqual([1]);
  });

  it("通知期间禁止写入", () => {
    const { log } = createLog();
    let code: string | undefined;
    log.subscribe(() => {
      try {
        log.append(createTurnStart("ts-002", 1));
      } catch (error) {
        code = (error as { code?: string }).code;
      }
    });

    log.append(createTurnStart("ts-001", 1));
    expect(code).toBe(DataCode.ContextLogCorrupt);
  });

  it("patchFlags 入队 patch，flush 后按顺序落盘", async () => {
    const { log, store } = createLog();
    log.append(createUserMessage("user-001", 1, "hi"));
    log.patchFlags(["user-001"], { archived: true });

    expect(log.get("user-001")?.archived).toBe(true);
    await log.flush();
    expect(store.records.map((record) => record.op)).toEqual(["upsert", "patch"]);
    expect(store.records[1]).toMatchObject({
      op: "patch",
      ids: ["user-001"],
      flags: { archived: true },
    });
  });

  it("shouldPersist 过滤不落盘条目", async () => {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store, {
      shouldPersist: (entry) => entry.type !== "turn_start",
    });
    log.append(createTurnStart("ts-001", 1));
    log.append(createUserMessage("user-001", 1, "hi"));
    await log.flush();
    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({ op: "upsert", entry: { id: "user-001" } });
  });

  it("rewind 截断并落 truncate 记录，id 计数器不回退", async () => {
    const { log, store } = createLog();
    log.append(createUserMessage("user-001", 1, "a"));
    log.append(createAssistantText("asst-001", 1, 1, "b"));
    log.append(createUserMessage("user-002", 2, "c"));

    log.rewind("asst-001");
    expect(log.entries.map((entry) => entry.id)).toEqual(["user-001", "asst-001"]);
    expect(log.append(createUserMessage("user-003", 3, "d")).id).toBe("user-003");

    await log.flush();
    expect(store.records.some((record) => record.op === "truncate")).toBe(true);
    expect(store.records.at(-1)).toMatchObject({ op: "upsert", entry: { id: "user-003" } });
  });

  it("flush 串行：两批记录顺序保持", async () => {
    const { log, store } = createLog();
    log.append(createUserMessage("user-001", 1, "a"));
    const first = log.flush();
    log.append(createUserMessage("user-002", 2, "b"));
    const second = log.flush();

    await Promise.all([first, second]);
    expect(store.records.map((record) => (record.op === "upsert" ? record.entry.id : record.op))).toEqual([
      "user-001",
      "user-002",
    ]);
  });

  it("同一 tick 的两次 flush 不重叠：第二次等第一次的写落定", async () => {
    const store = new GatedMemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));
    const first = log.flush();
    log.append(createUserMessage("user-002", 2, "b"));
    const second = log.flush();

    // 第二次 flush 的调用发生在第一次还没开始写的时候：它必须排在第一次之后，
    // 不能因为第一次的写还在飞就立刻 resolve（那等于宣称记录已落盘）。
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    store.open();
    await Promise.all([first, second]);
    expect(store.batches).toEqual([["user-001", "user-002"]]);
  });

  it("同一 tick 的两次 flush 遇写失败时，后一批不会越过回填的批次", async () => {
    const store = new FailOnceMemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));
    const first = log.flush();
    log.append(createUserMessage("user-002", 2, "b"));
    const second = log.flush();

    await expect(first).rejects.toThrow(/disk full/);
    await second;
    // 回填的批次必须整体先于后续批次：文件里的 seq 只能单调递增。
    expect(store.batches).toEqual([["user-001", "user-002"]]);
    expect(store.records.map((record) => (record.op === "upsert" ? record.entry.id : record.op))).toEqual([
      "user-001",
      "user-002",
    ]);
  });

  it("并发 flush 与失败重试后，落盘 seq 仍严格递增且无重复", async () => {
    const store = new FailOnceMemoryStore(1);
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));
    log.append(createUserMessage("user-002", 2, "b"));

    // 同一 tick 连发 5 次：第一次写失败后，其余调用必须接着把回填批写完。
    const settled = Promise.allSettled([log.flush(), log.flush(), log.flush(), log.flush(), log.flush()]);
    log.append(createUserMessage("user-003", 3, "c"));
    await settled;
    await log.flush();

    expect(store.records.map((record) => (record.op === "upsert" ? record.entry.id : record.op))).toEqual([
      "user-001",
      "user-002",
      "user-003",
    ]);
    // 顺序即身份：文件里的 seq 只能递增，也不能出现两份同号记录（重试不得重复追加）。
    const seqs = store.records.map((record) => record.seq);
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("flush 在飞时 replace 拒绝执行", async () => {
    const store = new GatedMemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));
    const inFlight = log.flush();
    await Promise.resolve();
    await Promise.resolve();

    // 记录已经从 pending 里取走、正在写盘：此时整体替换会丢掉在飞记录并让 seq 重复。
    expect(() => log.replace({ entries: [] })).toThrow(/in flight/);

    store.open();
    await inFlight;
  });

  it("持久化钩子抛错时内存与待写队列都不留下半截记录", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const log = new JsonlContextLog(store, {
      prepareForPersistence: (entry) => {
        calls += 1;
        if (calls === 2) throw new Error("hook boom");
        return entry;
      },
    });

    expect(() =>
      log.appendMany([
        createUserMessage("user-001", 1, "a"),
        createAssistantText("asst-001", 1, 1, "b"),
      ]),
    ).toThrow(/hook boom/);

    expect(log.entries).toEqual([]);
    expect(log.get("user-001")).toBeUndefined();
    await log.flush();
    expect(store.records).toEqual([]);
    // 未消费的 id 序号不回退，但也不会留下幽灵条目。
    expect(log.append(createUserMessage("user-002", 2, "c")).id).toBe("user-002");
  });

  it("一次 flush 失败后，失败的记录不会被丢弃，下次 flush 一并落盘", async () => {
    let failNext = true;
    class FlakyStore extends MemoryStore {
      override async append(records: readonly JsonlRecord[]): Promise<void> {
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
        await super.append(records);
      }
    }
    const store = new FlakyStore();
    const log = new JsonlContextLog(store);

    log.append(createUserMessage("user-001", 1, "a"));
    await expect(log.flush()).rejects.toThrow(/disk full/);

    log.append(createUserMessage("user-002", 2, "b"));
    await log.flush();
    // user-001 当初写失败，必须回填待写队列，否则内存与磁盘同时没有它。
    expect(store.records.map((record) => (record.op === "upsert" ? record.entry.id : record.op))).toEqual([
      "user-001",
      "user-002",
    ]);
  });

  it("replace 用记录层 lastSeq 续号，新记录 seq 不与旧文件重复", async () => {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));
    log.append(createAssistantText("asst-001", 1, 1, "b"));
    await log.flush();

    const reloaded = new JsonlContextLog(store);
    // 3 条记录重放后只剩 2 个条目：seq 必须来自记录，而不是条目数量。
    reloaded.replace({
      entries: [...log.entries],
      lastSeq: 5,
    });
    reloaded.append(createUserMessage("user-002", 2, "c"));
    await reloaded.flush();

    const seqs = store.records.map((record) => record.seq);
    expect(seqs.at(-1)).toBe(6);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("replace 在有待写记录时拒绝执行，不静默丢弃", async () => {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));

    expect(() => log.replace({ entries: [] })).toThrow(/unflushed/i);
  });

  it("patchFlags 替换条目对象，已取出的快照保持稳定", async () => {
    const { log } = createLog();
    log.append(createUserMessage("user-001", 1, "a"));
    const snapshot = log.get("user-001");
    if (!snapshot) throw new Error("missing entry");

    log.patchFlags(["user-001"], { archived: true });

    expect(snapshot.archived).toBeUndefined();
    expect(log.get("user-001")).not.toBe(snapshot);
    expect(log.get("user-001")?.archived).toBe(true);
  });

  it("commitCompaction 把条目、归档标记与提交点写进同一个 append 批", async () => {
    const store = new GatedMemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));

    const committing = log.commitCompaction({
      entries: [createAssistantText("asst-001", 1, 1, "b")],
      archivedIds: ["user-001"],
      checkpoint,
    });
    expect(store.batches).toEqual([]);

    store.open();
    await committing;

    // 提交点必须晚于它要提交的那批记录，且与它们混在同一批里（I-5/I-19）。
    expect(store.batches).toEqual([["user-001"], ["asst-001", "patch", "checkpoint"]]);
    expect(log.get("user-001")?.archived).toBe(true);
    expect(log.get("asst-001")?.id).toBe("asst-001");
  });

  it("commitCompaction 写失败时内存与待写队列都不变", async () => {
    const store = new FailCommitMemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));
    await log.flush();
    const revision = log.revision;

    await expect(
      log.commitCompaction({
        entries: [createAssistantText("asst-001", 1, 1, "b")],
        archivedIds: ["user-001"],
        checkpoint,
      }),
    ).rejects.toThrow(/commit point rejected/);

    expect(log.entries.map((entry) => entry.id)).toEqual(["user-001"]);
    expect(log.get("user-001")?.archived).toBeUndefined();
    expect(log.revision).toBe(revision);
    // 失败的批次不进 pending：下一次 flush 不会把它偷偷补写到磁盘。
    await log.flush();
    expect(store.records).toHaveLength(1);
  });

  it("并发 flush 与 commitCompaction 后文件里的 seq 严格递增", async () => {
    const store = new MemoryStore();
    const log = new JsonlContextLog(store);
    log.append(createUserMessage("user-001", 1, "a"));

    await Promise.all([
      log.flush(),
      log.commitCompaction({ entries: [], archivedIds: [], checkpoint }),
      log.flush(),
    ]);

    const seqs = store.records.map((record) => record.seq);
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(store.records.at(-1)?.op).toBe("checkpoint");
  });

  it("replace 拒绝重复的条目 id，不静默丢掉先出现的条目", async () => {
    const log = new JsonlContextLog(new MemoryStore());
    const user = createUserMessage("user-001", 1, "a");

    expect(() => log.replace({ entries: [user, { ...user }] })).toThrow(/duplicate entry id user-001/i);
    expect(log.entries).toEqual([]);
  });
});
