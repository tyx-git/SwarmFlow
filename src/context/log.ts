// ContextLog：内存条目 + 索引 + 计数器 + 待写队列。
// 日志只追加；entry id / msgRef 一旦分配不再改变（见 data-model I-1/I-2）。
import { DataCode } from "../error/base.js";
import { contextError } from "./error.js";
import { LogIdAllocator } from "./entry/ids.js";
import { RefAllocator } from "./entry/refs.js";
import type { LogEntry, NewLogEntry } from "./entry/types.js";
import { SerialRunner } from "./storage/serial.js";
import type { ContextStore } from "./storage/store.js";
import type { CheckpointRecord, EntryFlags, JsonlRecord } from "./storage/types.js";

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

// 一次压缩提交的全部内容：折叠产物、被折叠条目的归档标记、提交点本身。
// 三者必须同生共死——分开写就会出现「摘要进了日志、提交点没进」的半截折叠
// （见 data-model I-5/I-19）。
export interface CompactionCommit {
  entries: readonly NewLogEntry[];
  archivedIds: readonly string[];
  checkpoint: CheckpointRecord;
}

export interface ContextLog {
  append(entry: NewLogEntry): LogEntry;
  appendMany(entries: readonly NewLogEntry[]): readonly LogEntry[];
  patchFlags(ids: readonly string[], flags: EntryFlags): void;
  // 提交点由日志自己写：条目、归档标记与 checkpoint 共用一个 append 批，
  // 落盘成功之后才改内存，失败即视为从未发生（见 data-model I-5/I-19）。
  commitCompaction(commit: CompactionCommit): Promise<readonly LogEntry[]>;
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
  // 批次顺序的唯一所有者：排队、串行、在飞均由此原语表达（见 storage/serial.ts）。
  private readonly writer = new SerialRunner();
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
      throw contextError(DataCode.ContextLogCorrupt, "ContextLog cannot be modified while notifying listeners");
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
      throw contextError(DataCode.ContextLogCorrupt, "ContextLog cannot be modified while notifying listeners");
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

  // 提交是一次 append：upsert（marker/context/summary）+ patch（archived）+ checkpoint
  // 排在同一批里。落盘成功之后才改内存——反过来先改内存，写盘一失败就是「内存里已
  // 折叠、磁盘上没有提交点」，那条折叠会在下次装载时被当成生效（见 data-model I-19）。
  commitCompaction(commit: CompactionCommit): Promise<readonly LogEntry[]> {
    return this.writer.run(async () => {
      if (this.notifying) {
        throw contextError(DataCode.ContextLogCorrupt, "ContextLog cannot be modified while notifying listeners");
      }
      // checkpoint 必须是文件里的最后一条：先把早先排队的记录写掉，否则并发 flush 会把
      // 更早的记录写到提交点之后，装载时就会看到「提交点之后还有未覆盖的旧记录」。
      await this.drain();

      const prepared = commit.entries.map((entry) => this.prepare(entry));
      const persistable = prepared.map((entry) => this.prepareForPersistence(entry));
      const records: JsonlRecord[] = [];
      prepared.forEach((entry, index) => {
        const stored = persistable[index];
        if (!stored) return;
        records.push({ v: 1, seq: this.nextSeq(), op: "upsert", ts: stored.timestamp, entry: stored });
      });

      const archived = commit.archivedIds.filter((id) => this.idIndex.get(id) !== undefined);
      if (archived.length > 0) {
        records.push({ v: 1, seq: this.nextSeq(), op: "patch", ids: archived, flags: { archived: true } });
      }
      records.push({ v: 1, seq: this.nextSeq(), op: "checkpoint", checkpoint: commit.checkpoint });

      // 内存改动全部在这一行之后：之前任何一步抛错，entriesList 与 pending 都还是提交前
      // 的样子（已分配的 id/msgRef/seq 留下空洞，只增不复用是合法的）。
      await this.store.append(records);

      prepared.forEach((entry) => {
        this.idIndex.set(entry.id, this.entriesList.length);
        this.entriesList.push(entry);
      });
      for (const id of archived) {
        const index = this.idIndex.get(id);
        if (index === undefined) continue;
        const next: LogEntry = { ...this.entriesList[index] };
        next.archived = true;
        this.entriesList[index] = next;
      }

      this.bump();
      return prepared;
    });
  }

  replace(source: ContextReplaceSource): void {
    if (this.notifying) {
      throw contextError(DataCode.ContextLogCorrupt, "ContextLog cannot be modified while notifying listeners");
    }
    if (this.pending.length > 0 || this.writer.busy) {
      throw contextError(
        DataCode.ContextLogCorrupt,
        this.writer.busy
          ? "ContextLog.replace cannot run while a flush is in flight; await flush before replacing"
          : "ContextLog.replace would drop unflushed records; flush before replacing",
      );
    }

    const entries = source.entries;
    // 条目 id 唯一是日志的基石（I-1）：重复 id 会让 idIndex 只剩后者，
    // 先出现的条目从此既不可寻址也不可投影——宁可拒绝装载，也不静默丢条目。
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.id)) {
        throw contextError(DataCode.ContextLogCorrupt, `ContextLog.replace received duplicate entry id ${entry.id}`);
      }
      seen.add(entry.id);
    }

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
      throw contextError(DataCode.ContextLogCorrupt, `Cannot rewind: entry ${fromEntryId} not found`);
    }
    if (this.notifying) {
      throw contextError(DataCode.ContextLogCorrupt, "ContextLog cannot be modified while notifying listeners");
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

  flush(): Promise<void> {
    // 排队与顺序由 writer 负责：屏障在「取 pending」之前生效，同一 tick 里的第二个
    // flush 会排在第一个之后，不会读到旧队列然后再叠一次 drain。
    return this.writer.run(() => this.drain());
  }

  private async drain(): Promise<void> {
    // 跑到 pending 为空：「flush 返回即全部落盘」，中途失败则整批回填后上抛。
    while (this.pending.length > 0) {
      const records = this.pending;
      this.pending = [];
      try {
        await this.store.append(records);
      } catch (error) {
        this.requeue(records);
        throw error;
      }
    }
  }

  // 写失败把这一批放回队首。回填发生在串行任务内，后批抢不到它前面；
  // 若改成丢弃，这批记录会在内存与磁盘同时消失（seq 已分配，无法重建）。
  // 重复写入是幂等安全的：upsert 按 id 覆盖。
  private requeue(batch: readonly JsonlRecord[]): void {
    this.pending = [...batch, ...this.pending];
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
