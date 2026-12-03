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
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { contextError } from "../error.js";
import type { LogEntry } from "../entry/types.js";
import { SerialRunner } from "./serial.js";
import type { ContextStore } from "./store.js";
import type {
  CheckpointRecord,
  ContextSnapshot,
  JsonlRecord,
  MetaCounters,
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

// 数据先落盘再发布：不 fsync 的 rename 在掉电后可能留下「大小正确但内容全零」
// 的文件。临时文件每次尝试都用新名字，失败的清理在 Windows 上会留下
// delete-pending 的名字，复用会让剩余重试全部失败。
async function writeAtomicDurable(filePath: string, payload: string): Promise<void> {
  const base = basename(filePath);
  let lastError: unknown;
  for (let attempt = 0; attempt < WRITE_RETRY_ATTEMPTS; attempt += 1) {
    const tempPath = join(
      dirname(filePath),
      `.tmp-${base}-${process.pid}-${Date.now().toString(36)}-${attempt}`,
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
      return;
    } catch (error) {
      lastError = error;
      await rm(tempPath, { force: true }).catch(() => {
        // 清理失败不能掩盖原始错误。
      });
      if (!isTransientFsError(error) || attempt === WRITE_RETRY_ATTEMPTS - 1) break;
      await sleep(backoffMs(attempt));
    }
  }
  throw lastError ?? new Error(`write ${filePath} failed without an error`);
}

// 追加日志：一次 append 一批记录写成连续的一段字节，fsync 后才返回。
// 不用 tmp+rename，因为日志只追加、不替换。
async function appendDurable(filePath: string, payload: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < WRITE_RETRY_ATTEMPTS; attempt += 1) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    // 本次追加的起点：失败时截回这里，否则残片会留在文件中间。
    let offset = -1;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      handle = await open(filePath, "a");
      offset = (await handle.stat()).size;
      await handle.writeFile(payload, "utf8");
      await handle.sync();
      return;
    } catch (error) {
      lastError = error;
      // 写了一半才失败时，重试会把整批再追加一遍，那一截残片就成了文件中间的坏行，
      // 下次读取直接判定整份日志损坏（只有末行允许截断）。写成功但 sync 失败同样要回滚：
      // 否则重试会重复写入，重复的 checkpoint 记录会让装载报 E_CONTEXT_CHECKPOINT_MISMATCH。
      if (handle !== undefined && offset >= 0) {
        await handle.truncate(offset).catch(() => {
          // 回滚失败说明这条会话已经无法保证自洽，只能把原始错误抛给调用方。
        });
      }
      if (!isTransientFsError(error) || attempt === WRITE_RETRY_ATTEMPTS - 1) break;
      await sleep(backoffMs(attempt));
    } finally {
      await handle
        ?.close()
        .catch(() => {
          // close 失败不能掩盖原始错误。
        });
    }
  }
  throw lastError ?? new Error(`append ${filePath} failed without an error`);
}

export class JsonlContextStore implements ContextStore {
  readonly directory: string;
  readonly logPath: string;
  readonly metaPath: string;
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
  // 复制两份全文。这里边读边解析，峰值只与单行相关。
  private async readRecords(): Promise<{ records: JsonlRecord[]; warnings: string[] }> {
    const records: JsonlRecord[] = [];
    const warnings: string[] = [];
    let lineNumber = 0;
    let pendingLine: string | null = null;

    let reader: ReturnType<typeof createInterface>;
    try {
      const stream = createReadStream(this.logPath, { encoding: "utf8" });
      reader = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of reader) {
        lineNumber += 1;
        if (pendingLine !== null) {
          consume(pendingLine, lineNumber - 1, false);
        }
        pendingLine = line;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { records: [], warnings: [] };
      }
      throw contextError("E_CONTEXT_LOG_CORRUPT", `Failed to read ${this.logPath}: ${String(error)}`, error);
    }

    // 最后一行可能因崩溃被截断：解析失败只告警、丢弃该行。
    if (pendingLine !== null) consume(pendingLine, lineNumber, true);
    return { records, warnings };

    function consume(line: string, number: number, isLast: boolean): void {
      if (line.trim() === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        if (isLast) {
          warnings.push(`dropped incomplete last line (${String(error)})`);
          return;
        }
        throw contextError(
          "E_CONTEXT_LOG_CORRUPT",
          `corrupt JSONL at line ${number}: ${String(error)}`,
          error,
        );
      }
      if (!isRecord(parsed)) {
        warnings.push(`ignored unknown record at line ${number}`);
        return;
      }
      records.push(parsed);
    }
  }

  async readSnapshot(): Promise<ContextSnapshot> {
    const { records, warnings } = await this.readRecords();
    const entries: LogEntry[] = [];
    const indexById = new Map<string, number>();
    const checkpoints: CheckpointRecord[] = [];
    let lastSeq = 0;

    for (const record of records) {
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
          const entry = entries[index];
          // 替换对象而不是原地改：重放期间 entries 会被 yield 给调用方，原地改
          // 会让已取出的引用看到后续 patch 的效果。
          const next: LogEntry = { ...entry };
          if (record.flags.archived !== undefined) next.archived = record.flags.archived;
          if (record.flags.discarded !== undefined) next.discarded = record.flags.discarded;
          entries[index] = next;
        }
        continue;
      }
      if (record.op === "truncate") {
        const index = indexById.get(record.fromEntryId);
        if (index === undefined) continue;
        const kept = entries.slice(0, index + 1);
        entries.length = 0;
        entries.push(...kept);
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

    const entries: LogEntry[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const parsed = JSON.parse(line) as LogEntry;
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
}

// 便于测试/诊断：逐行读取原始 JSONL（不重放 ops）。
export async function readLogLines(logPath: string): Promise<string[]> {
  const lines: string[] = [];
  const reader = createInterface({
    input: createReadStream(logPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of reader) lines.push(line);
  return lines;
}
