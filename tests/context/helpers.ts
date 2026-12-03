import type { LogEntry } from "../../src/context/entry/types.js";
import type {
  CheckpointRecord,
  ContextSnapshot,
  JsonlRecord,
  MetaCounters,
} from "../../src/context/storage/types.js";
import type { ContextStore } from "../../src/context/storage/store.js";

// 内存版 ContextStore：测试 log 与 compact flow，不触碰文件系统。
export class MemoryStore implements ContextStore {
  records: JsonlRecord[] = [];
  archives: Array<{ checkpointId: string; entries: LogEntry[] }> = [];
  meta: MetaCounters | null = null;
  appends = 0;

  async append(records: readonly JsonlRecord[]): Promise<void> {
    this.appends += 1;
    this.records.push(...records);
  }

  async readSnapshot(): Promise<ContextSnapshot> {
    return {
      entries: this.materialize(),
      lastSeq: this.records.reduce((max, record) => Math.max(max, record.seq), 0),
      checkpoints: await this.readCheckpoints(),
      warnings: [],
    };
  }

  async *readAll(): AsyncIterable<LogEntry> {
    for (const entry of this.materialize()) yield entry;
  }

  async readCheckpoints(): Promise<readonly CheckpointRecord[]> {
    return this.records
      .filter((record): record is Extract<JsonlRecord, { op: "checkpoint" }> => record.op === "checkpoint")
      .map((record) => record.checkpoint);
  }

  async writeArchive(
    checkpointId: string,
    entries: readonly LogEntry[],
  ): Promise<{ recordCount: number }> {
    this.archives.push({
      checkpointId,
      entries: entries.map((entry) => structuredClone(entry)),
    });
    return { recordCount: entries.length };
  }

  async readArchive(checkpointId: string): Promise<readonly LogEntry[] | null> {
    const archive = this.archives.find((candidate) => candidate.checkpointId === checkpointId);
    return archive ? archive.entries : null;
  }

  async readMeta(): Promise<MetaCounters | null> {
    return this.meta;
  }

  async writeMeta(meta: MetaCounters): Promise<void> {
    this.meta = meta;
  }

  materialize(): LogEntry[] {
    const entries: LogEntry[] = [];
    const indexById = new Map<string, number>();
    for (const record of this.records) {
      if (record.op === "upsert") {
        const copy = structuredClone(record.entry);
        const existing = indexById.get(copy.id);
        if (existing === undefined) {
          indexById.set(copy.id, entries.length);
          entries.push(copy);
        } else {
          entries[existing] = copy;
        }
      } else if (record.op === "patch") {
        for (const id of record.ids) {
          const index = indexById.get(id);
          if (index === undefined) continue;
          Object.assign(entries[index], record.flags);
        }
      } else if (record.op === "truncate") {
        const index = indexById.get(record.fromEntryId);
        if (index === undefined) continue;
        entries.length = index + 1;
        indexById.clear();
        entries.forEach((entry, entryIndex) => indexById.set(entry.id, entryIndex));
      }
    }
    return entries;
  }
}
