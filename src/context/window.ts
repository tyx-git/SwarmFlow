// 活动窗口与摘要覆盖展开：纯函数，只读入参。
import type { LogEntry } from "./entry/types.js";

export interface ActiveContextView {
  startIndex: number;
  visible: LogEntry[];
  summaries: LogEntry[];
  covered: ReadonlySet<string>;
}

function isSummary(entry: LogEntry): entry is LogEntry<"summary"> {
  return entry.type === "summary";
}

// 所有 summary（无论窗口内外）覆盖过的 entry id；用于判断 marker/summary 是否已被替换。
function collectCoveredIds(entries: readonly LogEntry[]): Set<string> {
  const covered = new Set<string>();
  for (const entry of entries) {
    if (!isSummary(entry)) continue;
    for (const id of entry.content.coveredEntryIds) covered.add(id);
  }
  return covered;
}

export function findActiveWindowStart(entries: readonly LogEntry[]): number {
  const covered = collectCoveredIds(entries);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "compact_marker" || entry.discarded) continue;
    if (covered.has(entry.id)) continue;
    // marker 之后是新窗口，但 marker 之前仍可能存在未折叠的存活条目：压缩会保留最近 N 条
    // 消息与 protectedTools 的调用，它们排在 marker 之前却必须继续参与投影，否则模型会
    // 丢掉最近几轮（往往正是当前任务），压缩后上下文以 assistant 消息结尾。
    let start = index + 1;
    for (let before = index - 1; before >= 0; before -= 1) {
      const candidate = entries[before];
      if (candidate.type === "system_prompt") break;
      if (candidate.discarded || candidate.apiRole === null) continue;
      if (candidate.archived || covered.has(candidate.id)) continue;
      start = before;
    }
    return start;
  }
  return 0;
}

export function buildActiveContextView(entries: readonly LogEntry[]): ActiveContextView {
  const startIndex = findActiveWindowStart(entries);
  const windowEntries = entries.slice(startIndex);

  const summariesById = new Map<string, LogEntry<"summary">>();
  for (const entry of windowEntries) {
    if (isSummary(entry)) summariesById.set(entry.id, entry);
  }

  const coveredByAnySummary = new Set<string>();
  for (const summary of summariesById.values()) {
    for (const id of summary.content.coveredEntryIds) coveredByAnySummary.add(id);
  }

  const covered = new Set<string>();
  const summaries: LogEntry[] = [];

  // 被覆盖的条目也要递归展开：summary 覆盖 summary 时，原始条目同样不投影。
  const markCovered = (id: string): void => {
    if (covered.has(id)) return;
    covered.add(id);
    const nested = summariesById.get(id);
    if (!nested) return;
    for (const inner of nested.content.coveredEntryIds) markCovered(inner);
  };

  for (const summary of summariesById.values()) {
    if (coveredByAnySummary.has(summary.id)) continue; // 已被更晚的 summary 替换
    summaries.push(summary);
    for (const id of summary.content.coveredEntryIds) markCovered(id);
  }

  const visible = windowEntries.filter((entry) => {
    if (entry.type === "summary") return false;
    // compact_marker 是窗口分隔标记，不是消息内容。
    if (entry.type === "compact_marker") return false;
    if (covered.has(entry.id)) return false;
    if (entry.discarded) return false;
    // 归档即「已折叠进摘要」：无论正文是否清除，都不再直接投影（data-model §7 / pipeline §2）。
    if (entry.archived) return false;
    return true;
  });

  return { startIndex, visible, summaries, covered };
}
