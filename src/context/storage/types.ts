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
