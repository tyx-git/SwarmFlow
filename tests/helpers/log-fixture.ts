/**
 * 测试夹具：一次性把整份日志写成当前 log.jsonl 格式（含 meta.json sidecar）。
 *
 * 生产代码只在首次保存时走 writeLogJsonlSnapshot；测试需要直接造出
 * “磁盘上已有会话”的状态，所以在这里统一封装。
 */

import { basename } from "node:path";

import { writeLogJsonlSnapshot } from "../../src/storage/log-jsonl.js";
import { saveSessionSidecars } from "../../src/storage/log-serialization.js";
import type { LogSessionMeta } from "../../src/storage/session-meta.js";
import { nowTimestamps } from "../../src/config/timestamps.js";
import type { LogEntry } from "../../src/context/entry/types.js";

export function saveLog(dir: string, meta: LogSessionMeta, entries: readonly LogEntry[]): void {
  const now = nowTimestamps();
  meta.updatedAt = now.utcIso;
  if (!meta.createdAt) meta.createdAt = now.utcIso;
  if (!meta.sessionId) meta.sessionId = basename(dir);
  writeLogJsonlSnapshot(dir, meta, entries);
  saveSessionSidecars(dir, meta);
}
