import type { LogEntry } from "../../src/context/entry/types.js";
import type {
  CheckpointRecord,
  ContextSnapshot,
  JsonlRecord,
  MetaCounters,
  SessionMarker,
} from "../../src/context/storage/types.js";
import type { ContextStore } from "../../src/context/storage/store.js";

// 内存版 ContextStore：测试 log 与 compact flow，不触碰文件系统。
export class MemoryStore implements ContextStore {
  records: JsonlRecord[] = [];
  archives: Array<{ checkpointId: string; entries: LogEntry[] }> = [];
  meta: MetaCounters | null = null;
  session: SessionMarker | null = null;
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

  async readSession(): Promise<SessionMarker | null> {
    return this.session;
  }

  async writeSession(marker: SessionMarker): Promise<void> {
    this.session = marker;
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

// 一批记录的可读标识：upsert 取 entry id，其它 op 取 op 名。
function batchIds(records: readonly JsonlRecord[]): string[] {
  return records.map((record) => (record.op === "upsert" ? record.entry.id : record.op));
}

// 把写卡在 gate 上：用于观测「在飞写」与同一 tick 的并发 flush。
export class GatedMemoryStore extends MemoryStore {
  readonly batches: string[][] = [];
  private release!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  override async append(records: readonly JsonlRecord[]): Promise<void> {
    await this.gate;
    this.batches.push(batchIds(records));
    await super.append(records);
  }

  open(): void {
    this.release();
  }
}

// 前 failures 次写失败、之后成功：用于观测回填批次与「失败不毒化后续」。
export class FailOnceMemoryStore extends MemoryStore {
  readonly batches: string[][] = [];
  private failures: number;

  constructor(failures = 1) {
    super();
    this.failures = failures;
  }

  override async append(records: readonly JsonlRecord[]): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("disk full");
    }
    this.batches.push(batchIds(records));
    await super.append(records);
  }
}

// 首次遇到含提交点的批次就失败：用于观测「提交失败零痕迹」。
export class FailCommitMemoryStore extends MemoryStore {
  readonly batches: string[][] = [];
  private failures = 1;

  override async append(records: readonly JsonlRecord[]): Promise<void> {
    if (this.failures > 0 && records.some((record) => record.op === "checkpoint")) {
      this.failures -= 1;
      throw new Error("commit point rejected");
    }
    this.batches.push(batchIds(records));
    await super.append(records);
  }
}
