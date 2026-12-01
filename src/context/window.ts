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
    return index + 1;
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
    if (covered.has(entry.id)) return false;
    if (entry.discarded) return false;
    if (entry.archived && entry.content === null) return false;
    return true;
  });

  return { startIndex, visible, summaries, covered };
}
