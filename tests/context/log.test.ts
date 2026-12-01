import { describe, expect, it } from "vitest";

import { createAssistantText, createTurnStart, createUserMessage } from "../../src/context/entry/factories.js";
import { JsonlContextLog } from "../../src/context/log.js";
import { MemoryStore } from "./helpers.js";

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
    expect(code).toBe("E_CONTEXT_LOG_CORRUPT");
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
});
