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

// 加载入口的输入：条目、记录层最后 seq（不是条目数量）、可选计数器快照。
export interface ContextReplaceSource {
  entries: readonly LogEntry[];
  lastSeq?: number;
  counters?: { entry?: Record<string, number>; ref?: number };
}

export interface ContextLog {
  append(entry: NewLogEntry): LogEntry;
  appendMany(entries: readonly NewLogEntry[]): readonly LogEntry[];
  patchFlags(ids: readonly string[], flags: EntryFlags): void;
  allocateSeq(): number;
  replace(source: ContextReplaceSource): void;
  rewind(fromEntryId: string): void;
  get(id: string): LogEntry | undefined;
  readonly entries: readonly LogEntry[];
  readonly revision: number;
  // 记录层序号（含 patch/truncate/checkpoint），不是条目数。
  readonly lastSeq: number;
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
  // 有 drain 正在进行（pending 可能已空、记录在 store 里还没落盘）。
  private writing = false;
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

  get lastSeq(): number {
    return this.seq;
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

    // 两阶段：先完整准备（分配 id/ref、跑持久化钩子），全部成功后才动内存与
    // 待写队列。任一条失败都不留下「已入内存、未入 pending」的半截状态。
    const prepared = entries.map((input) => this.prepare(input));
    const persistable = prepared.map((entry) => this.prepareForPersistence(entry));
    const records: JsonlRecord[] = [];
    for (let index = 0; index < prepared.length; index += 1) {
      const entry = persistable[index];
      if (!entry) continue;
      records.push({
        v: 1,
        seq: this.nextSeq(),
        op: "upsert",
        ts: entry.timestamp,
        entry,
      });
    }

    prepared.forEach((entry) => {
      this.idIndex.set(entry.id, this.entriesList.length);
      this.entriesList.push(entry);
    });
    this.pending.push(...records);

    this.bump();
    return prepared;
  }

  patchFlags(ids: readonly string[], flags: EntryFlags): void {
    if (this.notifying) {
      throw contextError("E_CONTEXT_LOG_CORRUPT", "ContextLog cannot be modified while notifying listeners");
    }

    // 替换对象而不是原地改：已取出的投影快照必须保持稳定，否则在飞的请求会
    // 看到折叠中途的状态。
    const changed: string[] = [];
    for (const id of ids) {
      const index = this.idIndex.get(id);
      if (index === undefined) continue;
      const entry = this.entriesList[index];
      const next: LogEntry = { ...entry };
      if (flags.archived !== undefined) next.archived = flags.archived;
      if (flags.discarded !== undefined) next.discarded = flags.discarded;
      this.entriesList[index] = next;
      changed.push(id);
    }
    if (changed.length === 0) return;

    this.pending.push({ v: 1, seq: this.nextSeq(), op: "patch", ids: changed, flags });
    this.bump();
  }

  allocateSeq(): number {
    return this.nextSeq();
  }

  replace(source: ContextReplaceSource): void {
    if (this.notifying) {
      throw contextError("E_CONTEXT_LOG_CORRUPT", "ContextLog cannot be modified while notifying listeners");
    }
    if (this.pending.length > 0 || this.writing) {
      throw contextError(
        "E_CONTEXT_LOG_CORRUPT",
        this.writing
          ? "ContextLog.replace cannot run while a flush is in flight; await flush before replacing"
          : "ContextLog.replace would drop unflushed records; flush before replacing",
      );
    }

    const entries = source.entries;
    this.entriesList = [...entries];
    // seq 是记录层的序号，含 patch/truncate/checkpoint；不能用条目数量代替，
    // 否则重启后新记录会与旧文件里的 seq 重复。
    this.seq = source.lastSeq ?? this.seq;
    this.idIndex.clear();
    entries.forEach((entry, index) => this.idIndex.set(entry.id, index));
    this.ids.restoreFrom(entries);
    this.refs.restoreFrom(entries);
    // 计数器快照只是「可能落后于日志」的补充：只向上合并。
    this.ids.restoreCounters(source.counters?.entry);
    this.refs.restoreCounters(source.counters?.ref);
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
    // 每个 flush 都排到上一个 flush 的任务之后：屏障必须在「取 pending」之前生效，
    // 否则同一 tick 里的第二个 flush 读到的是旧链，两个 drain 会叠在一起——
    // 一旦前一批写失败回填，后一批已经落盘，文件里的 seq 顺序就倒了。
    const task = this.flushChain.then(() => this.drain());
    // 链本身挂吞错的影子 promise：一次失败不让后续 flush 连带失败，调用方拿到的仍是真实结果。
    this.flushChain = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  private async drain(): Promise<void> {
    this.writing = true;
    try {
      while (this.pending.length > 0) {
        const records = this.pending;
        this.pending = [];
        try {
          await this.store.append(records);
        } catch (error) {
          // 写失败时把记录放回队首，否则这批记录永久丢失（内存与磁盘同时没有）。
          // 放回而不是丢弃：seq 已分配，重复写入自身幂等（upsert 按 id 覆盖）。
          // 回填发生在串行任务内部，因此不会有别的批次抢在它前面落盘。
          this.pending = [...records, ...this.pending];
          throw error;
        }
      }
    } finally {
      this.writing = false;
    }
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
