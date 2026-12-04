// 持久化接口：日志追加、加载、归档与 meta。实现见 jsonl.ts。
import type { LogEntry } from "../entry/types.js";
import type {
  CheckpointRecord,
  ContextSnapshot,
  JsonlRecord,
  MetaCounters,
  SessionMarker,
} from "./types.js";

export interface ContextStore {
  // 串行追加；一次最多一个 checkpoint，且必须是最后一条。
  // 实现必须保证「写失败不毒化后续写入」，且返回的 promise 反映真实结果。
  append(records: readonly JsonlRecord[]): Promise<void>;
  // 一次读完并重放：条目、最后记录 seq、checkpoint 列表。
  // 坏行（非末尾截断）抛 DataCode.ContextLogCorrupt。
  readSnapshot(): Promise<ContextSnapshot>;
  // 按 seq 顺序重放 ops，产出最终条目；语义与 readSnapshot 一致。
  readAll(): AsyncIterable<LogEntry>;
  readCheckpoints(): Promise<readonly CheckpointRecord[]>;
  writeArchive(checkpointId: string, entries: readonly LogEntry[]): Promise<{ recordCount: number }>;
  // 读回归档条目；归档不存在返回 null（索引文件是诊断数据，缺失不影响读取）。
  readArchive(checkpointId: string): Promise<readonly LogEntry[] | null>;
  readMeta(): Promise<MetaCounters | null>;
  writeMeta(meta: MetaCounters): Promise<void>;
  // 目录归属：缺失返回 null（首次使用）；存在但不合法抛 DataCode.ContextLogCorrupt。
  readSession(): Promise<SessionMarker | null>;
  writeSession(marker: SessionMarker): Promise<void>;
}
