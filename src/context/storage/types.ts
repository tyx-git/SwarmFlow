// JSONL 存储的记录类型：日志是唯一真源，字段名与 TS 保持一致（camelCase）。
import type { LogEntry } from "../entry/types.js";

export interface EntryFlags {
  archived?: boolean;
  discarded?: boolean;
}

export type JsonlRecord =
  | { v: 1; seq: number; op: "upsert"; ts: number; entry: LogEntry }
  | { v: 1; seq: number; op: "patch"; ids: string[]; flags: EntryFlags }
  | { v: 1; seq: number; op: "truncate"; fromEntryId: string }
  | { v: 1; seq: number; op: "checkpoint"; checkpoint: CheckpointRecord };

export interface CheckpointRecord {
  checkpointId: string;
  archiveFile: string;
  archiveIndexFile: string;
  compactIndex: number;
  scenario: "auto" | "manual" | "before_turn" | "mid_turn";
  markerId: string;
  contextId: string;
}

// 一次加载得到的完整快照：日志的唯一真源重放结果。seq 域来自记录本身
// （不是条目数量），checkpoint 按 seq 顺序。warnings 是加载期可容忍的问题。
export interface ContextSnapshot {
  entries: readonly LogEntry[];
  lastSeq: number;
  checkpoints: readonly CheckpointRecord[];
  warnings: readonly string[];
}

// 会话目录的归属标记：这个目录属于哪个会话，只由 session.json 决定
// （见 data-model I-17）。缺失视为首次使用，冲突则拒绝装载。
export interface SessionMarker {
  version: 1;
  sessionId: string;
  createdAt: number;
}

export interface MetaCounters {
  version: 1;
  sessionId: string;
  lastSeq: number;
  lastCheckpointId: string | null;
  counters: { entry: Record<string, number>; ref: number };
  createdAt: number;
  updatedAt: number;
}

export const LOG_JSONL_VERSION = 1;
