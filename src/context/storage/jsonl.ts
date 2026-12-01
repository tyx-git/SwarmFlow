// JSONL 存储实现：单目录下 log.jsonl + meta.json + archive/。
// 单进程单写者，写入串行；崩溃时容忍最后一行不完整。
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { contextError } from "../error.js";
import type { LogEntry } from "../entry/types.js";
import type { ContextStore } from "./store.js";
import type { CheckpointRecord, JsonlRecord, MetaCounters } from "./types.js";

function isRecord(value: unknown): value is JsonlRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record["v"] === 1 && typeof record["op"] === "string";
}

export class JsonlContextStore implements ContextStore {
  readonly directory: string;
  readonly logPath: string;
  readonly metaPath: string;
  readonly archiveDir: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(directory: string) {
    this.directory = directory;
    this.logPath = join(directory, "log.jsonl");
    this.metaPath = join(directory, "meta.json");
    this.archiveDir = join(directory, "archive");
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.archiveDir, { recursive: true });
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
    this.queue = this.queue.then(async () => {
      await this.ensureDirectory();
      await writeFile(this.logPath, payload, { encoding: "utf8", flag: "a" });
    });
    await this.queue;
  }

  private async readRecords(): Promise<{ records: JsonlRecord[]; warnings: string[] }> {
    let text: string;
    try {
      text = await readFile(this.logPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { records: [], warnings: [] };
      }
      throw contextError("E_CONTEXT_LOG_CORRUPT", `Failed to read ${this.logPath}: ${String(error)}`, error);
    }

    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    const records: JsonlRecord[] = [];
    const warnings: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        if (index === lines.length - 1) {
          warnings.push(`dropped incomplete last line (${String(error)})`);
          continue;
        }
        throw contextError(
          "E_CONTEXT_LOG_CORRUPT",
          `corrupt JSONL at line ${index + 1}: ${String(error)}`,
          error,
        );
      }
      if (!isRecord(parsed)) {
        warnings.push(`ignored unknown record at line ${index + 1}`);
        continue;
      }
      records.push(parsed);
    }
    return { records, warnings };
  }

  async *readAll(): AsyncIterable<LogEntry> {
    const { records } = await this.readRecords();
    const entries: LogEntry[] = [];
    const indexById = new Map<string, number>();

    for (const record of records) {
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
          if (record.flags.archived !== undefined) entry.archived = record.flags.archived;
          if (record.flags.discarded !== undefined) entry.discarded = record.flags.discarded;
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
      }
    }

    for (const entry of entries) yield entry;
  }

  async readCheckpoints(): Promise<readonly CheckpointRecord[]> {
    const { records } = await this.readRecords();
    return records
      .filter((record): record is Extract<JsonlRecord, { op: "checkpoint" }> => record.op === "checkpoint")
      .map((record) => record.checkpoint);
  }

  async writeArchive(
    checkpointId: string,
    entries: readonly LogEntry[],
  ): Promise<{ recordCount: number }> {
    try {
      await this.ensureDirectory();
      const archivePath = join(this.archiveDir, `${checkpointId}.jsonl`);
      const indexPath = join(this.archiveDir, `${checkpointId}.meta.json`);
      const payload = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";

      const archiveTmp = `${archivePath}.tmp`;
      await writeFile(archiveTmp, payload, "utf8");
      await rename(archiveTmp, archivePath);

      const indexTmp = `${indexPath}.tmp`;
      await writeFile(
        indexTmp,
        JSON.stringify(
          {
            checkpointId,
            recordCount: entries.length,
            ids: entries.map((entry) => entry.id),
            createdAt: Date.now(),
          },
          null,
          2,
        ),
        "utf8",
      );
      await rename(indexTmp, indexPath);
      return { recordCount: entries.length };
    } catch (error) {
      throw contextError(
        "E_COMPACT_ARCHIVE_REQUIRED",
        `Failed to write archive for ${checkpointId}: ${String(error)}`,
        error,
      );
    }
  }

  async readMeta(): Promise<MetaCounters | null> {
    try {
      return JSON.parse(await readFile(this.metaPath, "utf8")) as MetaCounters;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return null;
    }
  }

  async writeMeta(meta: MetaCounters): Promise<void> {
    await mkdir(dirname(this.metaPath), { recursive: true });
    const tempPath = `${this.metaPath}.tmp`;
    await writeFile(tempPath, JSON.stringify(meta, null, 2), "utf8");
    await rename(tempPath, this.metaPath);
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
