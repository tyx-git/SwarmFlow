// 持久化接口：日志追加、加载、归档与 meta。实现见 jsonl.ts。
import type { LogEntry } from "../entry/types.js";
import type { CheckpointRecord, JsonlRecord, MetaCounters } from "./types.js";

export interface ContextStore {
  // 串行追加；一次最多一个 checkpoint，且必须是最后一条。
  append(records: readonly JsonlRecord[]): Promise<void>;
  // 按 seq 顺序重放 ops，产出最终条目；坏行（非末尾截断）抛 E_CONTEXT_LOG_CORRUPT。
  readAll(): AsyncIterable<LogEntry>;
  readCheckpoints(): Promise<readonly CheckpointRecord[]>;
  writeArchive(checkpointId: string, entries: readonly LogEntry[]): Promise<{ recordCount: number }>;
  readMeta(): Promise<MetaCounters | null>;
  writeMeta(meta: MetaCounters): Promise<void>;
}
