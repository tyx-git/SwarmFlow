// ContextLog：内存条目 + 索引 + 计数器 + 待写队列。
// 日志只追加；entry id / msgRef 一旦分配不再改变（见 data-model I-1/I-2）。
import { contextError } from "./error.js";
import { LogIdAllocator } from "./entry/ids.js";
import { RefAllocator } from "./entry/refs.js";
import type { LogEntry, NewLogEntry } from "./entry/types.js";
import type { ContextStore } from "./storage/store.js";
import type { EntryFlags, JsonlRecord } from "./storage/types.js";

export interface ContextLogOptions {
  shouldPersist?: (entry: LogEntry) => boolean;
  prepareForPersistence?: (entry: LogEntry) => LogEntry | null;
}

export interface ContextLog {
  append(entry: NewLogEntry): LogEntry;
  appendMany(entries: readonly NewLogEntry[]): readonly LogEntry[];
  patchFlags(ids: readonly string[], flags: EntryFlags): void;
  allocateSeq(): number;
  replace(entries: readonly LogEntry[]): void;
  rewind(fromEntryId: string): void;
  get(id: string): LogEntry | undefined;
  readonly entries: readonly LogEntry[];
  readonly revision: number;
  subscribe(listener: () => void): () => void;
  flush(): Promise<void>;
  readonly ids: LogIdAllocator;
  readonly refs: RefAllocator;
}

export class JsonlContextLog implements ContextLog {
  private entriesList: LogEntry[] = [];
  private revisionValue = 0;
  private listeners = new Set<() => void>();
  private pending: JsonlRecord[] = [];
  private flushChain: Promise<void> = Promise.resolve();
  private notifying = false;
  private idIndex = new Map<string, number>();
  private seq = 0;

  readonly ids = new LogIdAllocator();
  readonly refs = new RefAllocator();

  constructor(
    private readonly store: ContextStore,
    private readonly options: ContextLogOptions = {},
  ) {}

  get entries(): readonly LogEntry[] {
    return this.entriesList;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get(id: string): LogEntry | undefined {
    const index = this.idIndex.get(id);
    return index === undefined ? undefined : this.entriesList[index];
  }

  append(entry: NewLogEntry): LogEntry {
    const entries = this.appendMany([entry]);
    return entries[0] as LogEntry;
  }

  appendMany(entries: readonly NewLogEntry[]): readonly LogEntry[] {
    if (entries.length === 0) return [];
    if (this.notifying) {
      throw contextError("E_CONTEXT_LOG_CORRUPT", "ContextLog cannot be modified while notifying listeners");
    }

    // 先完整准备（分配 id/ref），任一条失败都不产生部分写入。
    const prepared = entries.map((input) => this.prepare(input));

    for (const entry of prepared) {
      this.idIndex.set(entry.id, this.entriesList.length);
      this.entriesList.push(entry);
      const persistable = this.prepareForPersistence(entry);
      if (persistable) {
        this.pending.push({
          v: 1,
          seq: this.nextSeq(),
          op: "upsert",
          ts: persistable.timestamp,
          entry: persistable,
        });
      }
    }

    this.bump();
    return prepared;
  }

  patchFlags(ids: readonly string[], flags: EntryFlags): void {
    if (this.notifying) {
      throw contextError("E_CONTEXT_LOG_CORRUPT", "ContextLog cannot be modified while notifying listeners");
    }

    const changed: string[] = [];
    for (const id of ids) {
      const entry = this.get(id);
      if (!entry) continue;
      if (flags.archived !== undefined) entry.archived = flags.archived;
      if (flags.discarded !== undefined) entry.discarded = flags.discarded;
      changed.push(id);
    }
    if (changed.length === 0) return;

    this.pending.push({ v: 1, seq: this.nextSeq(), op: "patch", ids: changed, flags });
    this.bump();
  }

  allocateSeq(): number {
    return this.nextSeq();
  }

  replace(entries: readonly LogEntry[]): void {
    this.entriesList = [...entries];
    this.pending = [];
    this.seq = entries.length;
    this.idIndex.clear();
    entries.forEach((entry, index) => this.idIndex.set(entry.id, index));
    this.ids.restoreFrom(entries);
    this.refs.restoreFrom(entries);
    this.bump();
  }

  rewind(fromEntryId: string): void {
    const index = this.idIndex.get(fromEntryId);
    if (index === undefined) {
      throw contextError("E_CONTEXT_LOG_CORRUPT", `Cannot rewind: entry ${fromEntryId} not found`);
    }
    if (this.notifying) {
      throw contextError("E_CONTEXT_LOG_CORRUPT", "ContextLog cannot be modified while notifying listeners");
    }

    this.entriesList = this.entriesList.slice(0, index + 1);
    this.idIndex.clear();
    this.entriesList.forEach((entry, entryIndex) => this.idIndex.set(entry.id, entryIndex));
    this.pending.push({
      v: 1,
      seq: this.nextSeq(),
      op: "truncate",
      fromEntryId,
    });
    this.bump();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async flush(): Promise<void> {
    const records = this.pending;
    this.pending = [];
    if (records.length > 0) {
      this.flushChain = this.flushChain.then(() => this.store.append(records));
    }
    await this.flushChain;
  }

  private prepare(input: NewLogEntry): LogEntry {
    const entry: LogEntry = {
      ...input,
      id: input.id ?? this.ids.next(input.type),
      timestamp: input.timestamp ?? Date.now(),
    };
    if (entry.apiRole !== null && entry.meta?.["msgRef"] === undefined) {
      entry.meta = { ...entry.meta, msgRef: this.refs.next() };
    }
    return entry;
  }

  private prepareForPersistence(entry: LogEntry): LogEntry | null {
    if (this.options.shouldPersist && !this.options.shouldPersist(entry)) return null;
    if (this.options.prepareForPersistence) {
      return this.options.prepareForPersistence(entry);
    }
    return entry;
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private bump(): void {
    this.revisionValue += 1;
    this.notifying = true;
    try {
      for (const listener of this.listeners) {
        try {
          listener();
        } catch {
          // 监听器异常隔离：不得影响日志状态。
        }
      }
    } finally {
      this.notifying = false;
    }
  }
}
