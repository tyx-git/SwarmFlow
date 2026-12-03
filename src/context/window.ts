// 活动窗口与摘要覆盖展开：纯函数，只读入参。
import type { LogEntry } from "./entry/types.js";
import { defaultTokenEstimator, type TokenEstimator } from "./token.js";

export interface ActiveContextView {
  startIndex: number;
  visible: LogEntry[];
  summaries: LogEntry[];
  covered: ReadonlySet<string>;
}

export interface FoldCandidateOptions {
  // 保留最近 N 条消息原文（默认 20）。
  preserveRecentMessages?: number;
  // 再按 token 预算从末尾保留（0 表示不额外保留）。
  preserveRecentTokens?: number;
  // 这些工具的调用与其结果不参与折叠。
  protectedTools?: readonly string[];
  estimator?: TokenEstimator;
}

export const DEFAULT_PRESERVE_RECENT_MESSAGES = 20;

export function isSummary(entry: LogEntry): entry is LogEntry<"summary"> {
  return entry.type === "summary";
}

// 所有 summary（无论窗口内外）覆盖过的 entry id；用于判断 marker/summary 是否已被替换。
// 只算未被丢弃的 summary：加载期修复坏 checkpoint 会把 summary 标记为 discarded，
// 它的覆盖范围同时失效，否则原文永远不会回到活动窗口。
function collectCoveredIds(entries: readonly LogEntry[]): Set<string> {
  const covered = new Set<string>();
  for (const entry of entries) {
    if (!isSummary(entry) || entry.discarded === true) continue;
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
    // 被丢弃的 summary（加载期修复坏 checkpoint 时打的）不再覆盖任何条目，
    // 否则被它折叠掉的原文永远回不到投影里。
    if (isSummary(entry) && entry.discarded !== true) summariesById.set(entry.id, entry);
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

function isProtectedEntry(entry: LogEntry, protectedTools: ReadonlySet<string>): boolean {
  if (entry.type === "tool_call") {
    const content = entry.content as { name?: string };
    return typeof content.name === "string" && protectedTools.has(content.name);
  }
  if (entry.type === "tool_result") {
    const content = entry.content as { toolName?: string };
    return typeof content.toolName === "string" && protectedTools.has(content.toolName);
  }
  return false;
}

// 一个 turn 是「reasoning run + 紧随的 assistant 文本/工具调用 burst + 按 callId 配对的全部结果」。
// 折叠必须整组进行：严格回显 thinking 的 provider 会拒绝缺 reasoning 的 assistant 工具轮次，
// 任何 OpenAI wire 都会拒绝 call 已消失的 result（对照 billion-context kernel/src/turn-integrity.ts）。
// 分组按数组相邻性：burst 与其前方的 reasoning run 配对，结果按 callId 跨距离归属（并行调用可任意交错）。
// 组之间不相交：一个条目至多属于一个组。
function computeTurnGroups(entries: readonly LogEntry[]): string[][] {
  const isAssistantAct = (entry: LogEntry): boolean =>
    entry.type === "assistant_text" || entry.type === "tool_call";
  const isReasoning = (entry: LogEntry): boolean => entry.type === "reasoning";

  // callId → 结果的 entry id；同一 callId 被重复回显时取首个。
  const resultIdByCallId = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type !== "tool_result") continue;
    const content = entry.content as { toolCallId?: string };
    if (typeof content.toolCallId !== "string") continue;
    if (!resultIdByCallId.has(content.toolCallId)) {
      resultIdByCallId.set(content.toolCallId, entry.id);
    }
  }

  const grouped = new Set<string>();
  const groups: string[][] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (grouped.has(entry.id)) continue;
    if (!isReasoning(entry) && !isAssistantAct(entry)) continue;

    // 向前吃掉相邻的 assistant burst 与它前面的 reasoning run。
    let start = index;
    if (!isReasoning(entry)) {
      while (start > 0 && isAssistantAct(entries[start - 1])) start -= 1;
    }
    while (start > 0 && isReasoning(entries[start - 1])) start -= 1;

    let burstStart = start;
    while (burstStart < entries.length && isReasoning(entries[burstStart])) burstStart += 1;
    // 只有 reasoning run 而没有 burst：孤立 reasoning，无配对约束。
    if (burstStart >= entries.length || !isAssistantAct(entries[burstStart])) continue;

    let burstEnd = burstStart;
    while (burstEnd + 1 < entries.length && isAssistantAct(entries[burstEnd + 1])) burstEnd += 1;

    const members = new Set<string>();
    for (let cursor = start; cursor <= burstEnd; cursor += 1) {
      const member = entries[cursor];
      members.add(member.id);
      if (member.type !== "tool_call") continue;
      const content = member.content as { id?: string };
      if (typeof content.id !== "string") continue;
      const resultId = resultIdByCallId.get(content.id);
      if (resultId !== undefined) members.add(resultId);
    }
    for (const id of members) grouped.add(id);
    groups.push([...members]);
  }
  return groups;
}

// 「哪些条目可以折叠」的唯一定义：压缩流与检索都用它，避免两处判定漂移。
// 顺序即语义：先按活动窗口取候选，再去保护区，再保留近期消息与近期 token，最后把切点对齐到 turn 组边界。
export function selectFoldableEntries(
  entries: readonly LogEntry[],
  options: FoldCandidateOptions = {},
): LogEntry[] {
  const view = buildActiveContextView(entries);
  const estimator = options.estimator ?? defaultTokenEstimator;
  const protectedTools = new Set(options.protectedTools ?? []);

  // 上一轮的 summary 必须作为下一轮的输入：新 checkpoint 会把窗口起点推到新的
  // compact_marker 之后，旧的 summary 一旦不被重新摘要，就会被静默挤出活动上下文。
  const activeSummaryIds = new Set(view.summaries.map((summary) => summary.id));
  const visibleIds = new Set(view.visible.map((entry) => entry.id));

  let candidates = entries
    .slice(view.startIndex)
    .filter(
      (entry) =>
        entry.apiRole !== null &&
        entry.type !== "system_prompt" &&
        entry.type !== "compact_context" &&
        (entry.type === "summary" ? activeSummaryIds.has(entry.id) : visibleIds.has(entry.id)),
    );
  if (protectedTools.size > 0) {
    candidates = candidates.filter((entry) => !isProtectedEntry(entry, protectedTools));
  }

  const preserveMessages = options.preserveRecentMessages ?? DEFAULT_PRESERVE_RECENT_MESSAGES;
  candidates = candidates.slice(0, Math.max(0, candidates.length - preserveMessages));

  const preserveTokens = options.preserveRecentTokens ?? 0;
  if (preserveTokens > 0) {
    let kept = 0;
    while (candidates.length > 0 && kept < preserveTokens) {
      const entry = candidates.pop();
      if (!entry) break;
      kept += estimator.estimateEntry(entry);
    }
  }

  return withdrawSplitTurns(candidates, entries);
}

// 切点落在 turn 组中间时，把已入选的那一半退回窗口，让整组留在可见侧。
// 为什么不反向「把另一半拉进来」：拉进来会把最近保留区（甚至进行中的当前 turn）
// 一并折进历史，而这些是调用方明确要求保留的；两侧代价不对称，退回只是少压一点。
// 只裁决可见条目：已被 block 覆盖的成员本来就不在窗口里，不构成切分
// （对照 billion-context computeIntegrityWithdrawals 的 invisibleIds）。
function withdrawSplitTurns(candidates: readonly LogEntry[], entries: readonly LogEntry[]): LogEntry[] {
  const groups = computeTurnGroups(entries);
  if (groups.length === 0) return [...candidates];

  const candidateIds = new Set(candidates.map((entry) => entry.id));
  const visibleIds = new Set(buildActiveContextView(entries).visible.map((entry) => entry.id));
  const withdrawn = new Set<string>();

  for (const group of groups) {
    const folded = group.filter((id) => candidateIds.has(id));
    if (folded.length === 0 || folded.length === group.length) continue;
    const keptVisible = group.some((id) => !candidateIds.has(id) && visibleIds.has(id));
    if (!keptVisible) continue;
    // 组内不相交，所以一趟即可：退出的只会是这一组的成员，不会影响别的组。
    for (const id of folded) withdrawn.add(id);
  }

  if (withdrawn.size === 0) return [...candidates];
  return candidates.filter((entry) => !withdrawn.has(entry.id));
}
