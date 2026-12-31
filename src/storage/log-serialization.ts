/**
 * 会话日志的持久化入口。
 *
 * 运行期读取只认 log.jsonl；保存走 Session.persistToDisk。
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { LOG_JSONL, loadLogJsonl } from "./log-jsonl.js";
import { saveSessionMeta, type LogSessionMeta } from "./session-meta.js";
import { nowTimestamps, isSameUtcMinute } from "../config/index.js";
import { SystemError } from "../lib/index.js";

export type { LoadLogResult } from "./log-codec.js";

/** 更新项目元数据中的最后活跃时间（跨分钟才写，避免检查点反复重写） */
function updateProjectLastActive(projectDir: string, lastActiveAt: string): boolean {
  const projectJson = join(projectDir, "project.json");
  if (!existsSync(projectJson)) return true;
  try {
    const raw = JSON.parse(readFileSync(projectJson, "utf-8"));
    if (isSameUtcMinute(raw.last_active_at, lastActiveAt)) return true;
    raw.last_active_at = lastActiveAt;
    const tmp = projectJson + ".tmp";
    writeFileSync(tmp, JSON.stringify(raw));
    renameSync(tmp, projectJson);
    return true;
  } catch {
    return false;
  }
}

/** 写 meta.json 与 project.json。 */
export function saveSessionSidecars(dir: string, meta: LogSessionMeta): boolean {
  const now = nowTimestamps();
  meta.updatedAt = now.utcIso;
  if (!meta.createdAt) meta.createdAt = now.utcIso;
  if (!meta.sessionId) meta.sessionId = basename(dir);

  let ok = true;
  try {
    saveSessionMeta(dir, meta);
  } catch {
    ok = false;
  }
  if (!updateProjectLastActive(dirname(dir), meta.updatedAt)) ok = false;
  return ok;
}

/** 读取会话日志：只认 log.jsonl，缺失即抛错。 */
export function loadLog(dir: string) {
  if (!existsSync(join(dir, LOG_JSONL))) {
    throw new SystemError(`No ${LOG_JSONL} found in ${dir}`);
  }
  return loadLogJsonl(dir);
}
