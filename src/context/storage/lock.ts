// DirectoryLock：同一会话目录同一时间只允许一个进程装载。
//
// 进程内的写入顺序由 SerialRunner 保证；跨进程只能靠文件系统原语。Windows 上
// 「长期占住一个句柄」不能当锁：libuv 以 FILE_SHARE_READ|WRITE|DELETE 打开文件，
// 别的进程照样能删除或替换它（delete-pending 就是这么来的）。跨平台原子的只有
// mkdir（EEXIST）与 open(..., "wx")（CREATE_NEW）。这里用 mkdir——锁本身是个目录，
// 可以在里面放 owner.json 写明是谁占着，而建目录的原子性由文件系统保证。
import { rmSync } from "node:fs";
import { mkdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import { DataCode } from "../../error/base.js";
import { contextError } from "../error.js";
import { ignoreAsyncError, writeAtomicDurable } from "./atomic.js";
import { retryTransient } from "./fsretry.js";

export interface LockOwner {
  version: 1;
  pid: number;
  host: string;
  sessionId: string;
  acquiredAt: number;
}

export interface DirectoryLockOptions {
  // 刷新锁目录 mtime 的间隔：持有者活着时锁不该被判僵尸。
  heartbeatMs?: number;
  // mtime 超过这个时长且无法确认持有者存活，就当作崩溃遗留。
  staleMs?: number;
  // 等锁的上限；到点仍被活着的进程占着就报 DataCode.ContextLockHeld。
  acquireTimeoutMs?: number;
}

const DEFAULT_OPTIONS: Required<DirectoryLockOptions> = {
  heartbeatMs: 10_000,
  staleMs: 30_000,
  acquireTimeoutMs: 5_000,
};

const POLL_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// pid 是否活着：kill(pid, 0) 不发信号只探活；EPERM 说明进程存在但属于别人。
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class DirectoryLock {
  readonly path: string;
  private timer: NodeJS.Timeout | null;
  private readonly exitHook: () => void;

  private constructor(
    lockPath: string,
    options: Required<DirectoryLockOptions>,
  ) {
    this.path = lockPath;
    // 进程退出（含异常退出前能跑到的路径）兜底清锁：同步删除，异步的活不到这里。
    this.exitHook = () => {
      rmSync(this.path, { recursive: true, force: true });
    };
    process.on("exit", this.exitHook);
    // unref：锁不该拖住进程退出；心跳只为让其他实例知道我们还活着。
    this.timer = setInterval(() => {
      const now = new Date();
      void utimes(this.path, now, now).catch(ignoreAsyncError);
    }, options.heartbeatMs);
    this.timer.unref();
  }

  static async acquire(directory: string, options: DirectoryLockOptions = {}): Promise<DirectoryLock> {
    const resolved: Required<DirectoryLockOptions> = { ...DEFAULT_OPTIONS, ...options };
    const lockPath = join(directory, ".lock");
    const deadline = Date.now() + resolved.acquireTimeoutMs;

    for (;;) {
      await mkdir(directory, { recursive: true });
      try {
        // recursive 必须是 false：true 会把 EEXIST 吞掉，原子获取变成永远成功。
        await mkdir(lockPath, { recursive: false });
        const owner: LockOwner = {
          version: 1,
          pid: process.pid,
          host: hostname(),
          sessionId: directory,
          acquiredAt: Date.now(),
        };
        // 先拿到目录再写 owner：写失败则释放，不把没有归属的锁留给别人。
        try {
          await writeAtomicDurable(join(lockPath, "owner.json"), JSON.stringify(owner, null, 2));
        } catch (error) {
          await DirectoryLock.releaseDirectory(lockPath);
          throw error;
        }
        return new DirectoryLock(lockPath, resolved);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }

      const holder = await readOwner(lockPath);
      if (await isStale(lockPath, holder, resolved.staleMs)) {
        await DirectoryLock.releaseDirectory(lockPath);
        continue;
      }
      if (Date.now() >= deadline) {
        throw contextError(
          DataCode.ContextLockHeld,
          `Context directory ${directory} is locked by pid ${holder?.pid ?? "unknown"} on ${
            holder?.host ?? "unknown"
          }${holder ? ` since ${new Date(holder.acquiredAt).toISOString()}` : ""}`,
        );
      }
      await sleep(POLL_MS);
    }
  }

  async release(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    process.off("exit", this.exitHook);
    // Windows 上刚写过的文件可能短暂被占用，释放也要走瞬态重试。
    await retryTransient(`release ${this.path}`, () => DirectoryLock.releaseDirectory(this.path));
  }

  private static async releaseDirectory(lockPath: string): Promise<void> {
    await rm(lockPath, { recursive: true, force: true });
  }
}

async function readOwner(lockPath: string): Promise<LockOwner | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(lockPath, "owner.json"), "utf8"));
    const owner = parsed as Partial<LockOwner> | null;
    if (!owner || typeof owner.pid !== "number" || typeof owner.host !== "string") return null;
    return owner as LockOwner;
  } catch {
    // 归属文件缺失或损坏不影响「锁还在」这个事实：僵尸判定退回 mtime。
    return null;
  }
}

// 僵尸判定：同机且 pid 已消失时立即接管（最常见的崩溃遗留）；否则只认 mtime，
// 因为跨机器时 pid 与 host 都没有可比性。
async function isStale(lockPath: string, holder: LockOwner | null, staleMs: number): Promise<boolean> {
  if (holder !== null && holder.host === hostname() && !isProcessAlive(holder.pid)) return true;
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > staleMs;
  } catch (error) {
    // 锁刚被别人释放：下一轮循环直接重新获取。
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
