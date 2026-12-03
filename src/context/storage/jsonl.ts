// JSONL 存储实现：单目录下 log.jsonl + meta.json + archive/。
// 单进程单写者，写入串行；崩溃时容忍最后一行不完整。
//
// 写入分两层（参照 billion-context 的 kernel/persist 分工，去掉本场景不需要
// 的部分）：
//   机制层 —— 原子写、fsync、瞬态错误重试，本文件私有；
//   策略层 —— 目录、记录形状、校验、加载顺序，由调用方决定。
// log.jsonl 是唯一真源；meta.json 只是诊断缓存，不参与恢复。
import { createReadStream } from "node:fs";
import { open, readFile, rename, rm, mkdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { isToolsFailure } from "../../error/base.js";
import type { ToolsResult } from "../../error/base.js";
import { contextError } from "../error.js";
import type { LogEntry } from "../entry/types.js";
import { SerialRunner } from "./serial.js";
import type { ContextStore } from "./store.js";
import type {
  CheckpointRecord,
  ContextSnapshot,
  JsonlRecord,
  MetaCounters,
  SessionMarker,
} from "./types.js";

// 瞬态文件系统错误：Windows 上 AV/索引器/SMB 会短暂锁住刚写的文件，
// POSIX 上目录竞争也会退化成 ENOENT/ENOTDIR。只有这些值得重试。
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOENT", "ENOTDIR"]);
const WRITE_RETRY_ATTEMPTS = 6;
const WRITE_RETRY_BASE_MS = 50;
const WRITE_RETRY_MAX_MS = 1_600;

function isRecord(value: unknown): value is JsonlRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record["v"] === 1 && typeof record["op"] === "string";
}

function isLogEntry(value: unknown): value is LogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry["id"] === "string" && typeof entry["type"] === "string";
}

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && TRANSIENT_FS_CODES.has(code);
}

function backoffMs(attempt: number): number {
  return Math.min(WRITE_RETRY_BASE_MS * 2 ** attempt, WRITE_RETRY_MAX_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const NOOP_ASYNC = (): void => {
  // 清理与回滚失败不能掩盖原始错误。
};

// 瞬态错误退避重试的公共骨架：写临时文件与追加日志只有「怎么失败、失败了怎么办」
// 不同，重试判定、退避与「没有错误对象」的兜底应当只有一份。
async function retryTransient<T>(
  describe: string,
  attempt: (index: number) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let index = 0; index < WRITE_RETRY_ATTEMPTS; index += 1) {
    try {
      return await attempt(index);
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || index === WRITE_RETRY_ATTEMPTS - 1) break;
      await sleep(backoffMs(index));
    }
  }
  throw lastError ?? new Error(`${describe} failed without an error`);
}

// 数据先落盘再发布：不 fsync 的 rename 在掉电后可能留下「大小正确但内容全零」
// 的文件。临时文件每次尝试都用新名字，失败的清理在 Windows 上会留下
// delete-pending 的名字，复用会让剩余重试全部失败。
async function writeAtomicDurable(filePath: string, payload: string): Promise<void> {
  const base = basename(filePath);
  await retryTransient(`write ${filePath}`, async (index) => {
    const tempPath = join(
      dirname(filePath),
      `.tmp-${base}-${process.pid}-${Date.now().toString(36)}-${index}`,
    );
    try {
      await mkdir(dirname(filePath), { recursive: true });
      const handle = await open(tempPath, "w");
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(NOOP_ASYNC);
      throw error;
    }
  });
}

// 追加日志：一次 append 一批记录写成连续的一段字节，fsync 后才返回。
// 不用 tmp+rename，因为日志只追加、不替换。
async function appendDurable(filePath: string, payload: string): Promise<void> {
  await retryTransient(`append ${filePath}`, async () => {
    await mkdir(dirname(filePath), { recursive: true });
    const handle = await openAppend(filePath);
    try {
      // 本次追加的起点（已去掉上次崩溃留下的残行）：失败时截回这里。
      const offset = await repairedOffset(handle);
      try {
        await writeAt(handle, Buffer.from(payload, "utf8"), offset);
        await handle.sync();
      } catch (error) {
        // ===== 危险：这段回滚不是防御性代码，删掉会让日志永久损坏 =====
        // 追加写不是原子动作。走到这里意味着本次尝试已经写了若干字节才失败（ENOSPC/EIO）。
        // 若不截回起点就直接进入下一次重试，残片会变成文件中间的半行，
        // 而读取端只容忍「末行」截断（中间坏行直接判 E_CONTEXT_LOG_CORRUPT），
        // 结果是整份会话日志从此不可装载。
        // 同理，「写成功但 sync() 失败」也必须回滚：否则重试会写出一模一样的第二批，
        // 重复的 checkpoint 记录让 validateCheckpoints 判定日志自相矛盾。
        // 回滚自身失败时不再重试，把原始错误交出去——文件已无法保证自洽，不能假装成功。
        // 改动追加写（换 writev、加压缩、合并批次）之前，先补一条能覆盖本分支的测试。
        await handle.truncate(offset).catch(NOOP_ASYNC);
        throw error;
      }
    } finally {
      await handle.close().catch(NOOP_ASYNC);
    }
  });
}

// 追加用的句柄。用 r+ 而不是 a/a+：Windows 上以追加模式打开的句柄不能 ftruncate，
// 回滚与清理残行都会 EPERM。r+ 需要文件已存在，缺失时用 w+ 新建。
async function openAppend(filePath: string): Promise<FileHandle> {
  try {
    return await open(filePath, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return await open(filePath, "w+");
  }
}

// 定位写：不开追加模式，就得自己保证「写到文件尾」。
async function writeAt(handle: FileHandle, buffer: Buffer, offset: number): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, offset + written);
    if (bytesWritten === 0) throw new Error("append made no progress");
    written += bytesWritten;
  }
}

// 崩溃可能留下半行 JSON：写到一半断电。残行只在**末位**时读取端才容忍，一旦在它
// 后面追加，它就变成中间坏行，整份日志都会判损坏。所以追加前先把残行截掉，把
// 「上次崩溃」与「本次写入」彻底隔开。
async function repairedOffset(handle: FileHandle): Promise<number> {
  const size = (await handle.stat()).size;
  if (size === 0) return 0;

  const tail = Buffer.alloc(1);
  await handle.read(tail, 0, 1, size - 1);
  if (tail[0] === 0x0a) return size;

  const start = await lastNewlineEnd(handle, size);
  await handle.truncate(start);
  return start;
}

// 从文件尾部向前分块找最后一个换行的下一个偏移；整个文件没有换行时返回 0。
async function lastNewlineEnd(handle: FileHandle, size: number): Promise<number> {
  const chunk = 4_096;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - chunk);
    const buffer = Buffer.alloc(end - start);
    await handle.read(buffer, 0, buffer.length, start);
    const index = buffer.lastIndexOf(0x0a);
    if (index >= 0) return start + index + 1;
    end = start;
  }
  return 0;
}

export class JsonlContextStore implements ContextStore {
  readonly directory: string;
  readonly logPath: string;
  readonly metaPath: string;
  readonly sessionPath: string;
  readonly archiveDir: string;
  // 写队列的唯一所有者：append / writeArchive / writeMeta 共用这一条实例，
  // 因此同一 log 文件内的追加顺序与调用顺序一致。跨文件（log / archive / meta）
  // 的先后不构成不变量——任一侧先落盘，加载期都能恢复（见 data-model I-16）。
  private readonly queue = new SerialRunner();
  private checkpointCache: CheckpointRecord[] | null = null;

  constructor(directory: string) {
    this.directory = directory;
    this.logPath = join(directory, "log.jsonl");
    this.metaPath = join(directory, "meta.json");
    this.sessionPath = join(directory, "session.json");
    this.archiveDir = join(directory, "archive");
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.run(task);
  }

  async append(records: readonly JsonlRecord[]): Promise<void> {
    if (records.length === 0) return;

    const checkpointIndexes = records
      .map((record, index) => (record.op === "checkpoint" ? index : -1))
      .filter((index) => index >= 0);
    if (checkpointIndexes.length > 1) {
      throw new Error("append accepts at most one checkpoint record");
    }
    if (checkpointIndexes.length === 1 && checkpointIndexes[0] !== records.length - 1) {
      throw new Error("checkpoint record must be the last record of an append batch");
    }

    const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    await this.enqueue(async () => {
      await appendDurable(this.logPath, payload);
      if (checkpointIndexes.length === 1) this.checkpointCache = null;
    });
  }

  // 流式逐行读：日志只追加且会话可能很长，整文件 readFile + split 会在内存里
  // 复制两份全文。这里边读边 yield，峰值只与单行相关，重放侧也不必再攒一份
  // 记录数组。
  private async *readRecords(sink: { warnings: string[] }): AsyncGenerator<JsonlRecord> {
    let lineNumber = 0;
    let pendingLine: string | null = null;

    const stream = createReadStream(this.logPath, { encoding: "utf8" });
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        lineNumber += 1;
        // 延迟一行再判定：只有「最后一行」的解析失败才允许容忍。
        if (pendingLine !== null) {
          const record = parseLine(pendingLine, lineNumber - 1, false);
          if (record !== null) yield record;
        }
        pendingLine = line;
      }
      if (pendingLine !== null) {
        const record = parseLine(pendingLine, lineNumber, true);
        if (record !== null) yield record;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // 行内错误已经带行号，别再包一层「Failed to read」把它埋掉。
      if (isToolsFailure(error as ToolsResult<unknown>)) throw error;
      throw contextError("E_CONTEXT_LOG_CORRUPT", `Failed to read ${this.logPath}: ${String(error)}`, error);
    } finally {
      // 显式关闭：Windows 上泄漏的读句柄会让目录无法删除或重命名。
      reader.close();
      stream.destroy();
    }

    function parseLine(line: string, number: number, isLast: boolean): JsonlRecord | null {
      if (line.trim() === "") return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        if (isLast) {
          sink.warnings.push(`dropped incomplete last line (${String(error)})`);
          return null;
        }
        throw contextError(
          "E_CONTEXT_LOG_CORRUPT",
          `corrupt JSONL at line ${number}: ${String(error)}`,
          error,
        );
      }
      if (!isRecord(parsed)) {
        sink.warnings.push(`ignored unknown record at line ${number}`);
        return null;
      }
      return parsed;
    }
  }

  async readSnapshot(): Promise<ContextSnapshot> {
    const warnings: string[] = [];
    const entries: LogEntry[] = [];
    const indexById = new Map<string, number>();
    const checkpoints: CheckpointRecord[] = [];
    let lastSeq = 0;

    // 边读边重放：不保留记录数组。
    for await (const record of this.readRecords({ warnings })) {
      if (record.seq > lastSeq) lastSeq = record.seq;
      if (record.op === "upsert") {
        const existing = indexById.get(record.entry.id);
        if (existing === undefined) {
          indexById.set(record.entry.id, entries.length);
          entries.push(record.entry);
        } else {
          entries[existing] = record.entry;
        }
        continue;
      }
      if (record.op === "patch") {
        for (const id of record.ids) {
          const index = indexById.get(id);
          if (index === undefined) continue;
          // 替换对象而不是原地改：重放期间 entries 会被 yield 给调用方，原地改
          // 会让已取出的引用看到后续 patch 的效果。
          const next: LogEntry = { ...entries[index] };
          if (record.flags.archived !== undefined) next.archived = record.flags.archived;
          if (record.flags.discarded !== undefined) next.discarded = record.flags.discarded;
          entries[index] = next;
        }
        continue;
      }
      if (record.op === "truncate") {
        const index = indexById.get(record.fromEntryId);
        if (index === undefined) continue;
        const keptLength = index + 1;
        entries.length = keptLength;
        indexById.clear();
        entries.forEach((entry, entryIndex) => indexById.set(entry.id, entryIndex));
        continue;
      }
      checkpoints.push(record.checkpoint);
    }

    this.checkpointCache = checkpoints;
    return { entries, lastSeq, checkpoints, warnings };
  }

  async *readAll(): AsyncIterable<LogEntry> {
    const snapshot = await this.readSnapshot();
    for (const entry of snapshot.entries) yield entry;
  }

  async readCheckpoints(): Promise<readonly CheckpointRecord[]> {
    if (this.checkpointCache !== null) return this.checkpointCache;
    const snapshot = await this.readSnapshot();
    return snapshot.checkpoints;
  }

  async writeArchive(
    checkpointId: string,
    entries: readonly LogEntry[],
  ): Promise<{ recordCount: number }> {
    const archivePath = join(this.archiveDir, `${checkpointId}.jsonl`);
    const indexPath = join(this.archiveDir, `${checkpointId}.meta.json`);
    const payload = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    const indexPayload = JSON.stringify(
      {
        checkpointId,
        recordCount: entries.length,
        ids: entries.map((entry) => entry.id),
        createdAt: Date.now(),
      },
      null,
      2,
    );
    try {
      await this.enqueue(async () => {
        await writeAtomicDurable(archivePath, payload);
        await writeAtomicDurable(indexPath, indexPayload);
      });
      return { recordCount: entries.length };
    } catch (error) {
      throw contextError(
        "E_COMPACT_ARCHIVE_REQUIRED",
        `Failed to write archive for ${checkpointId}: ${String(error)}`,
        error,
      );
    }
  }

  // 只读归档：归档缺失返回 null，让调用方按「坏 checkpoint」处理（I-9）。
  async readArchive(checkpointId: string): Promise<readonly LogEntry[] | null> {
    const archivePath = join(this.archiveDir, `${checkpointId}.jsonl`);
    let text: string;
    try {
      text = await readFile(archivePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw contextError("E_CONTEXT_LOG_CORRUPT", `Failed to read ${archivePath}: ${String(error)}`, error);
    }

    // 归档是一次性完整写入，与日志的行规则一致：非法行一律判损坏，
    // 没有「末行可容忍」的例外（归档缺内容就等于 checkpoint 不可信）。
    const entries: LogEntry[] = [];
    let lineNumber = 0;
    for (const line of text.split("\n")) {
      lineNumber += 1;
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw contextError(
          "E_CONTEXT_LOG_CORRUPT",
          `corrupt archive line ${lineNumber} of ${archivePath}: ${String(error)}`,
          error,
        );
      }
      if (!isLogEntry(parsed)) {
        throw contextError(
          "E_CONTEXT_LOG_CORRUPT",
          `invalid archive entry at line ${lineNumber} of ${archivePath}`,
        );
      }
      entries.push(parsed);
    }
    return entries;
  }

  // meta 是诊断缓存：损坏或缺失都不影响恢复（seq / 计数器从 log.jsonl 重放）。
  async readMeta(): Promise<MetaCounters | null> {
    try {
      return JSON.parse(await readFile(this.metaPath, "utf8")) as MetaCounters;
    } catch {
      return null;
    }
  }

  async writeMeta(meta: MetaCounters): Promise<void> {
    await this.enqueue(async () => {
      await writeAtomicDurable(this.metaPath, JSON.stringify(meta, null, 2));
    });
  }

  // 归属标记：缺失返回 null（首次使用）；存在但不合法就抛错——默默覆盖等于
  // 把别人的目录占为己有（见 data-model I-17）。
  async readSession(): Promise<SessionMarker | null> {
    let text: string;
    try {
      text = await readFile(this.sessionPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw contextError(
        "E_CONTEXT_LOG_CORRUPT",
        `Failed to read ${this.sessionPath}: ${String(error)}`,
        error,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw contextError(
        "E_CONTEXT_LOG_CORRUPT",
        `corrupt session marker ${this.sessionPath}: ${String(error)}`,
        error,
      );
    }
    const marker = parsed as Partial<SessionMarker> | null;
    if (!marker || marker.version !== 1 || typeof marker.sessionId !== "string") {
      throw contextError("E_CONTEXT_LOG_CORRUPT", `invalid session marker ${this.sessionPath}`);
    }
    return marker as SessionMarker;
  }

  async writeSession(marker: SessionMarker): Promise<void> {
    await this.enqueue(async () => {
      await writeAtomicDurable(this.sessionPath, JSON.stringify(marker, null, 2));
    });
  }
}

// 便于测试/诊断：逐行读取原始 JSONL（不重放 ops）。
export async function readLogLines(logPath: string): Promise<string[]> {
  const lines: string[] = [];
  const stream = createReadStream(logPath, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) lines.push(line);
  } finally {
    // 与 readRecords 同理：诊断用读也不能留下未关闭的句柄。
    reader.close();
    stream.destroy();
  }
  return lines;
}
