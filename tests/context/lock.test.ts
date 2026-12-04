import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SummarizeFn } from "../../src/context/compact/types.js";
import type { ContextManagerDeps } from "../../src/context/manager.js";
import { openContextSession } from "../../src/context/session.js";
import { JsonlContextStore } from "../../src/context/storage/jsonl.js";
import { DirectoryLock } from "../../src/context/storage/lock.js";
import type { LockOwner } from "../../src/context/storage/lock.js";
import { DataCode } from "../../src/error/base.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = join(".tmp", "tests", "context", "lock", randomUUID());
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("DirectoryLock", () => {
  it("同一目录第二次获取超时报 ContextLockHeld，释放后可再次获取", async () => {
    const dir = tempDir();
    const first = await DirectoryLock.acquire(dir, { acquireTimeoutMs: 100 });
    await expect(DirectoryLock.acquire(dir, { acquireTimeoutMs: 100 })).rejects.toMatchObject({
      code: DataCode.ContextLockHeld,
    });
    await first.release();
    const second = await DirectoryLock.acquire(dir, { acquireTimeoutMs: 100 });
    await expect(readFile(join(second.path, "owner.json"), "utf8")).resolves.toContain(
      `"pid": ${String(process.pid)}`,
    );
    await second.release();
  });

  it("没有 owner.json 时退回 mtime 判定：过期才接管", async () => {
    const dir = tempDir();
    await mkdir(join(dir, ".lock"), { recursive: true });
    await expect(
      DirectoryLock.acquire(dir, { acquireTimeoutMs: 100, staleMs: 60_000 }),
    ).rejects.toMatchObject({ code: DataCode.ContextLockHeld });
    const lock = await DirectoryLock.acquire(dir, { acquireTimeoutMs: 100, staleMs: 0 });
    await lock.release();
  });

  it("同机死进程留下的锁立即被接管", async () => {
    const dir = tempDir();
    const lockPath = join(dir, ".lock");
    await mkdir(lockPath, { recursive: true });
    const holder: LockOwner = {
      version: 1,
      // 同机的死 pid 是崩溃遗留的最常见形态；判定不看 mtime。
      pid: 999_999,
      host: hostname(),
      sessionId: dir,
      acquiredAt: Date.now(),
    };
    await writeFile(join(lockPath, "owner.json"), JSON.stringify(holder), "utf8");
    const lock = await DirectoryLock.acquire(dir, { acquireTimeoutMs: 500, staleMs: 60_000 });
    await lock.release();
  });

  it("锁目录里只有 owner.json，释放后目录为空", async () => {
    const dir = tempDir();
    const lock = await DirectoryLock.acquire(dir);
    await expect(readdir(lock.path)).resolves.toEqual(["owner.json"]);
    await lock.release();
    await expect(readdir(dir)).resolves.toEqual([]);
  });
});

describe("ContextSession 目录锁", () => {
  const summarize: SummarizeFn = async () => ({ summaries: [], continuation: "" });
  const budget: ContextManagerDeps = {
    getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
    getBudgetPercent: () => 100,
  };

  it("未 close 时第二个会话拿不到锁，close 后可以再次装载", async () => {
    const dir = tempDir();
    const first = openContextSession({
      directory: dir,
      summarize,
      budget,
      lockOptions: { acquireTimeoutMs: 100 },
    });
    await first.load();
    const second = openContextSession({
      directory: dir,
      summarize,
      budget,
      lockOptions: { acquireTimeoutMs: 100 },
    });
    await expect(second.load()).rejects.toMatchObject({ code: DataCode.ContextLockHeld });

    await first.close();
    await expect(second.load()).resolves.toMatchObject({ entries: [] });
    await second.close();

    await expect(readFile(join(dir, "session.json"), "utf8")).resolves.toContain('"unknown"');
    await expect(new JsonlContextStore(dir).readSnapshot()).resolves.toMatchObject({ entries: [] });
  });
});
