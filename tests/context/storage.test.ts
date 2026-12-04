import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createAssistantText, createUserMessage } from "../../src/context/entry/factories.js";
import type { LogEntry } from "../../src/context/entry/types.js";
import { JsonlContextStore } from "../../src/context/storage/jsonl.js";
import type {
  CheckpointRecord,
  JsonlRecord,
  MetaCounters,
} from "../../src/context/storage/types.js";
import { DataCode } from "../../src/error/base.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = join(".tmp", "tests", "context", randomUUID());
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function upsert(seq: number, entry: LogEntry): JsonlRecord {
  return { v: 1, seq, op: "upsert", ts: entry.timestamp, entry };
}

const checkpoint: CheckpointRecord = {
  checkpointId: "cp-001",
  archiveFile: "cp-001.jsonl",
  archiveIndexFile: "cp-001.meta.json",
  compactIndex: 1,
  scenario: "auto",
  markerId: "cm-001",
  contextId: "§ab12§",
};

describe("JsonlContextStore", () => {
  it("追加后按 seq 顺序重放条目", async () => {
    const store = new JsonlContextStore(tempDir());
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");
    await store.append([upsert(1, user), upsert(2, assistant)]);

    const ids: string[] = [];
    for await (const entry of store.readAll()) ids.push(entry.id);
    expect(ids).toEqual(["user-001", "asst-001"]);
  });

  it("并发 append 保持调用顺序", async () => {
    const store = new JsonlContextStore(tempDir());
    const first = createUserMessage("user-001", 1, "a");
    const second = createUserMessage("user-002", 2, "b");

    // 同一实例上的并发写共用一条队列：文件里的顺序必须等于调用顺序。
    await Promise.all([store.append([upsert(1, first)]), store.append([upsert(2, second)])]);

    const snapshot = await store.readSnapshot();
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["user-001", "user-002"]);
  });

  it("崩溃留下的末行残行在下次追加前被清掉，日志仍可重放", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    const store = new JsonlContextStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    const valid = JSON.stringify(upsert(1, user));
    // 模拟「写到一半断电」：末尾多出半行 JSON。
    await writeFile(join(dir, "log.jsonl"), `${valid}\n{"v":1,"seq":2,"op":"ups`, "utf8");

    // 读取端当下能容忍末位残行。
    const before = await store.readSnapshot();
    expect(before.entries.map((entry) => entry.id)).toEqual(["user-001"]);
    expect(before.warnings.some((warning) => warning.includes("dropped incomplete last line"))).toBe(true);

    // 追加时先把残行截掉：否则它变成中间坏行，之后的每次读取都会判整份日志损坏。
    await store.append([upsert(3, createUserMessage("user-002", 2, "world"))]);

    const after = await store.readSnapshot();
    expect(after.entries.map((entry) => entry.id)).toEqual(["user-001", "user-002"]);
    expect(after.warnings).toEqual([]);
    const raw = await readFile(join(dir, "log.jsonl"), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.trimEnd().split("\n")).toHaveLength(2);
  });

  it("重放 patch 与 truncate", async () => {
    const store = new JsonlContextStore(tempDir());
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");
    await store.append([
      upsert(1, user),
      upsert(2, assistant),
      { v: 1, seq: 3, op: "patch", ids: ["asst-001"], flags: { archived: true } },
      { v: 1, seq: 4, op: "truncate", fromEntryId: "user-001" },
    ]);

    const entries: LogEntry[] = [];
    for await (const entry of store.readAll()) entries.push(entry);
    expect(entries.map((entry) => entry.id)).toEqual(["user-001"]);
  });

  it("checkpoint 必须是最后一条，且一次最多一个", async () => {
    const store = new JsonlContextStore(tempDir());
    const user = createUserMessage("user-001", 1, "hello");

    await expect(
      store.append([{ v: 1, seq: 1, op: "checkpoint", checkpoint }, upsert(2, user)]),
    ).rejects.toThrow(/checkpoint/i);

    await expect(
      store.append([
        { v: 1, seq: 1, op: "checkpoint", checkpoint },
        { v: 1, seq: 2, op: "checkpoint", checkpoint: { ...checkpoint, checkpointId: "cp-002" } },
      ]),
    ).rejects.toThrow(/checkpoint/i);
  });

  it("坏 JSON 在中间行抛 ContextLogCorrupt，末尾截断行容忍", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    const store = new JsonlContextStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    const valid = JSON.stringify(upsert(1, user));

    await writeFile(join(dir, "log.jsonl"), `${valid}\nnot-json\n${valid}\n`, "utf8");
    await expect((async () => {
      for await (const _entry of store.readAll()) {
        // 消费完整个流
      }
    })()).rejects.toMatchObject({ code: DataCode.ContextLogCorrupt });

    await writeFile(join(dir, "log.jsonl"), `${valid}\n{"v":1,`, "utf8");
    const ids: string[] = [];
    for await (const entry of store.readAll()) ids.push(entry.id);
    expect(ids).toEqual(["user-001"]);
  });

  it("目录不存在时返回空流", async () => {
    const store = new JsonlContextStore(tempDir());
    let count = 0;
    for await (const _entry of store.readAll()) count += 1;
    expect(count).toBe(0);
  });

  it("writeArchive 写归档与索引；readCheckpoints 返回提交记录", async () => {
    const dir = tempDir();
    const store = new JsonlContextStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    await store.append([upsert(1, user), { v: 1, seq: 2, op: "checkpoint", checkpoint }]);

    expect(await store.readCheckpoints()).toEqual([checkpoint]);

    const result = await store.writeArchive("cp-001", [user]);
    expect(result.recordCount).toBe(1);

    const archive = await readFile(join(dir, "archive", "cp-001.jsonl"), "utf8");
    expect(archive.trim().split("\n")).toHaveLength(1);
    const index = JSON.parse(await readFile(join(dir, "archive", "cp-001.meta.json"), "utf8")) as {
      recordCount: number;
    };
    expect(index.recordCount).toBe(1);
  });

  it("meta 缺失返回 null，写入后可读回", async () => {
    const store = new JsonlContextStore(tempDir());
    expect(await store.readMeta()).toBeNull();

    const meta: MetaCounters = {
      version: 1,
      sessionId: "session-1",
      lastSeq: 2,
      lastCheckpointId: "cp-001",
      counters: { entry: { user: 1 }, ref: 1 },
      createdAt: 1,
      updatedAt: 2,
    };
    await store.writeMeta(meta);
    expect(await store.readMeta()).toEqual(meta);
  });

  it("耐久追加后没有临时文件残留，内容可完整重放", async () => {
    const dir = tempDir();
    const store = new JsonlContextStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    await store.append([upsert(1, user)]);

    expect((await readdir(dir)).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
    const snapshot = await store.readSnapshot();
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["user-001"]);
    expect(snapshot.lastSeq).toBe(1);
    expect(snapshot.warnings).toEqual([]);
  });

  it("一次追加失败不毒化写链，同一实例后续追加仍然成功", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    // 用同名目录占住 log.jsonl，制造不可重试的写失败。
    await mkdir(join(dir, "log.jsonl"));
    const store = new JsonlContextStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");

    await expect(store.append([upsert(1, user)])).rejects.toThrow();

    await rm(join(dir, "log.jsonl"), { recursive: true, force: true });
    await store.append([upsert(1, user)]);
    await store.append([upsert(2, assistant)]);
    const snapshot = await store.readSnapshot();
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["user-001", "asst-001"]);
  });

  it("readSnapshot 的 lastSeq 取自记录而不是条目数量", async () => {
    const store = new JsonlContextStore(tempDir());
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");
    await store.append([upsert(1, user), upsert(2, assistant)]);
    await store.append([{ v: 1, seq: 3, op: "patch", ids: ["asst-001"], flags: { archived: true } }]);
    await store.append([
      { v: 1, seq: 4, op: "truncate", fromEntryId: "user-001" },
      { v: 1, seq: 5, op: "checkpoint", checkpoint },
    ]);

    const snapshot = await store.readSnapshot();
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["user-001"]);
    expect(snapshot.lastSeq).toBe(5);
    expect(snapshot.checkpoints.map((record) => record.checkpointId)).toEqual(["cp-001"]);
  });

  it("checkpoint 列表缓存失效后重新读取", async () => {
    let reads = 0;
    class CountingStore extends JsonlContextStore {
      override async readSnapshot(): Promise<Awaited<ReturnType<JsonlContextStore["readSnapshot"]>>> {
        reads += 1;
        return super.readSnapshot();
      }
    }
    const dir = tempDir();
    const store = new CountingStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    await store.append([upsert(1, user), { v: 1, seq: 2, op: "checkpoint", checkpoint }]);

    expect(await store.readCheckpoints()).toEqual([checkpoint]);
    await store.readCheckpoints();
    // 第一次读文件，之后命中缓存。
    expect(reads).toBe(1);

    const second: CheckpointRecord = { ...checkpoint, checkpointId: "cp-002", compactIndex: 2 };
    await store.append([{ v: 1, seq: 3, op: "checkpoint", checkpoint: second }]);
    expect((await store.readCheckpoints()).map((record) => record.checkpointId)).toEqual([
      "cp-001",
      "cp-002",
    ]);
    expect(reads).toBe(2);
  });

  it("writeArchive 失败抛 CompactArchiveRequired 且不留临时文件", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    // archive 目录位置被文件占住，写归档必然失败。
    await writeFile(join(dir, "archive"), "x", "utf8");
    const store = new JsonlContextStore(dir);

    await expect(store.writeArchive("cp-001", [])).rejects.toMatchObject({
      code: DataCode.CompactArchiveRequired,
    });
    expect((await readdir(dir)).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  });

  it("中间坏行判损坏并带行号，包装层不吞掉行号", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");
    const lines = [JSON.stringify(upsert(1, user)), "{ not json", JSON.stringify(upsert(2, assistant))];
    await writeFile(join(dir, "log.jsonl"), `${lines.join("\n")}\n`, "utf8");
    const store = new JsonlContextStore(dir);

    // 坏行不在末位：整份日志不可信，必须报行号而不是笼统的读取失败。
    await expect(store.readSnapshot()).rejects.toMatchObject({
      code: DataCode.ContextLogCorrupt,
      message: expect.stringContaining("corrupt JSONL at line 2"),
    });
  });

  it("末行残行只告警，且被下一次追加清掉", async () => {
    const dir = tempDir();
    await mkdir(dir, { recursive: true });
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");
    await writeFile(
      join(dir, "log.jsonl"),
      `${JSON.stringify(upsert(1, user))}\n{"v":1,"seq":2,"op":"ups`,
      "utf8",
    );
    const store = new JsonlContextStore(dir);

    const truncated = await store.readSnapshot();
    expect(truncated.entries.map((entry) => entry.id)).toEqual(["user-001"]);
    expect(truncated.warnings).toEqual([expect.stringContaining("dropped incomplete last line")]);

    await store.append([upsert(2, assistant)]);
    const repaired = await store.readSnapshot();
    expect(repaired.entries.map((entry) => entry.id)).toEqual(["user-001", "asst-001"]);
    // 残行被截掉后不再是「末行」：重放必须干净，告警为空。
    expect(repaired.warnings).toEqual([]);
  });

  it("readSnapshot 与 readAll 给出同一 id 序列", async () => {
    const store = new JsonlContextStore(tempDir());
    const user = createUserMessage("user-001", 1, "hello");
    const assistant = createAssistantText("asst-001", 1, 1, "hi");
    await store.append([upsert(1, user), upsert(2, assistant)]);

    const ids: string[] = [];
    for await (const entry of store.readAll()) ids.push(entry.id);
    const snapshot = await store.readSnapshot();
    expect(ids).toEqual(snapshot.entries.map((entry) => entry.id));
  });

  it("归档含非法行时抛错而不是静默丢弃", async () => {
    const dir = tempDir();
    const store = new JsonlContextStore(dir);
    const user = createUserMessage("user-001", 1, "hello");
    await store.writeArchive("cp-001", [user]);
    await writeFile(join(dir, "archive", "cp-001.jsonl"), `${JSON.stringify(user)}\n{oops}\n`, "utf8");

    await expect(store.readArchive("cp-001")).rejects.toMatchObject({
      code: DataCode.ContextLogCorrupt,
      message: expect.stringContaining("corrupt archive line 2"),
    });
  });

  it("归属标记缺失返回 null，写入后可读回，非法内容判损坏", async () => {
    const dir = tempDir();
    const store = new JsonlContextStore(dir);
    expect(await store.readSession()).toBeNull();

    const marker = { version: 1 as const, sessionId: "sess-1", createdAt: 7 };
    await store.writeSession(marker);
    expect(await store.readSession()).toEqual(marker);

    // 归属信息不能猜：内容非法时拒绝装载，而不是静默当成首次使用。
    await writeFile(join(dir, "session.json"), '{"version":1}', "utf8");
    await expect(store.readSession()).rejects.toMatchObject({ code: DataCode.ContextLogCorrupt });
  });
});
