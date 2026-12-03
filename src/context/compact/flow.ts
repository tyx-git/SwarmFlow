// 压缩流程：候选范围 → 摘要阶段 → 校验 → archive → 追加条目 → checkpoint 提交。
// 提交前失败不产生可见修改；checkpoint 写出后视为已提交（见 compaction.md §5/§6）。
import { appError, isToolsFailure, type ToolsResult } from "../../error/base.js";
import { contextError } from "../error.js";
import { createCompactContext, createCompactMarker, createSummary } from "../entry/factories.js";
import type { LogEntry } from "../entry/types.js";
import { defaultTokenEstimator } from "../token.js";
import { buildActiveContextView } from "../window.js";
import { resolveThresholds } from "./threshold.js";
import type {
  CompactDeps,
  CompactOrigin,
  CompactRange,
  CompactResult,
  SummarizeResult,
} from "./types.js";

const RANGE_MAX_ENTRIES = 40;
const NO_REPLY = "<NO_REPLY>";
const CONTROL_MARKERS = ["[[", "]]", "<|", "§"];
const DEFAULT_PRESERVE_RECENT_MESSAGES = 20;

function toToolsFailure(error: unknown): ToolsResult<string> {
  if (isToolsFailure(error as ToolsResult<string>)) {
    return error as ToolsResult<string>;
  }
  return appError("E_COMPACT_UNKNOWN", error instanceof Error ? error.message : String(error), error);
}

function renderEntry(entry: LogEntry): string {
  const content = entry.content as Record<string, unknown> | null;
  if (!content) return `[${entry.type}]`;
  switch (entry.type) {
    case "user_message":
    case "agent_result":
    case "assistant_text":
    case "reasoning":
      return `[${entry.type}] ${String(content["text"] ?? "")}`;
    case "tool_call":
      return `[tool_call ${String(content["name"] ?? "")}] ${JSON.stringify(content["arguments"] ?? null)}`;
    case "tool_result":
      return `[tool_result ${String(content["toolName"] ?? "")}] ${String(content["content"] ?? "")}`;
    case "summary":
    case "compact_context":
      return `[${entry.type}] ${String(content["text"] ?? "")}`;
    default:
      return `[${entry.type}]`;
  }
}

function looksLikeControlMarker(text: string): boolean {
  return CONTROL_MARKERS.some((marker) => text.includes(marker));
}

function allocateContextId(): string {
  const hex = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0");
  return `§${hex}§`;
}

export class CompactFlow {
  private running = false;
  private autoCounts = new Map<number, number>();

  constructor(private readonly deps: CompactDeps) {}

  isRunning(): boolean {
    return this.running;
  }

  async run(origin: CompactOrigin): Promise<CompactResult> {
    if (this.running) {
      return this.skip(origin, "already_running");
    }

    this.running = true;
    try {
      return await this.execute(origin);
    } catch (error) {
      return this.fail(origin, toToolsFailure(error));
    } finally {
      this.running = false;
    }
  }

  private async execute(origin: CompactOrigin): Promise<CompactResult> {
    const thresholds = resolveThresholds(this.deps.thresholds);
    const estimator = this.deps.tokenEstimator ?? defaultTokenEstimator;
    const entries = this.deps.log.entries;
    const automatic = origin !== "manual";
    const currentTurn = entries.length > 0 ? entries[entries.length - 1].turnIndex : 0;

    let budget: number;
    try {
      budget = this.deps.manager.budgetInfo().budget;
    } catch (error) {
      return this.fail(origin, toToolsFailure(error));
    }

    const lastTokenUpdate = [...entries]
      .reverse()
      .find((entry): entry is LogEntry<"token_update"> => entry.type === "token_update");
    const totalTokens = lastTokenUpdate
      ? lastTokenUpdate.content.inputTokens + lastTokenUpdate.content.outputTokens
      : 0;

    if (automatic && totalTokens <= budget * thresholds.triggerPct) {
      return this.skip(origin, "below_threshold");
    }
    if (automatic) {
      const used = this.autoCounts.get(currentTurn) ?? 0;
      if (used >= thresholds.maxAutoPerTurn) {
        return this.skip(origin, "turn_limit");
      }
    }

    const view = buildActiveContextView(entries);
    const protectedTools = new Set(this.deps.protectedTools ?? []);
    const isProtected = (entry: LogEntry): boolean => {
      if (entry.type === "tool_call") {
        const content = entry.content as { name?: string };
        return typeof content.name === "string" && protectedTools.has(content.name);
      }
      if (entry.type === "tool_result") {
        const content = entry.content as { toolName?: string };
        return typeof content.toolName === "string" && protectedTools.has(content.toolName);
      }
      return false;
    };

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
    candidates = candidates.filter((entry) => !isProtected(entry));

    const preserveMessages = this.deps.preserveRecentMessages ?? DEFAULT_PRESERVE_RECENT_MESSAGES;
    candidates = candidates.slice(0, Math.max(0, candidates.length - preserveMessages));

    const preserveTokens = this.deps.preserveRecentTokens ?? 0;
    if (preserveTokens > 0) {
      let kept = 0;
      while (candidates.length > 0 && kept < preserveTokens) {
        const entry = candidates.pop();
        if (!entry) break;
        kept += estimator.estimateEntry(entry);
      }
    }

    if (candidates.length === 0) {
      return this.skip(origin, "no_candidates");
    }

    const ranges: CompactRange[] = [];
    for (let start = 0; start < candidates.length; start += RANGE_MAX_ENTRIES) {
      const chunk = candidates.slice(start, start + RANGE_MAX_ENTRIES);
      let tokenEstimate = 0;
      for (const entry of chunk) tokenEstimate += estimator.estimateEntry(entry);
      ranges.push({
        startEntryId: chunk[0].id,
        endEntryId: chunk[chunk.length - 1].id,
        entryIds: chunk.map((entry) => entry.id),
        text: chunk.map(renderEntry).join("\n\n"),
        tokenEstimate,
      });
    }

    this.deps.events?.emit({ type: "compact_start", origin });

    let summarized: SummarizeResult;
    try {
      summarized = await this.deps.summarize({
        ranges,
        turnIndex: currentTurn,
        maxSummaryChars: thresholds.maxSummaryChars,
      });
    } catch (error) {
      return this.fail(origin, toToolsFailure(error));
    }

    const summaryByRange = new Map<number, string>();
    for (const item of summarized.summaries) {
      if (!Number.isInteger(item.rangeIndex) || item.rangeIndex < 0 || item.rangeIndex >= ranges.length) continue;
      summaryByRange.set(item.rangeIndex, item.text.trim());
    }
    const summaryTexts = ranges.map((_, index) => summaryByRange.get(index) ?? "");
    if (!summaryTexts.every((text) => text.length > 0 && text.length <= thresholds.maxSummaryChars)) {
      return this.fail(
        origin,
        contextError(
          "E_COMPACT_NO_REDUCTION",
          `Summaries must cover all ${ranges.length} range(s) and stay within ${thresholds.maxSummaryChars} chars`,
        ),
      );
    }

    const continuation = summarized.continuation.trim();
    if (
      continuation.length < thresholds.minContinuationChars ||
      continuation.length > thresholds.maxContinuationChars ||
      continuation === NO_REPLY ||
      looksLikeControlMarker(continuation)
    ) {
      return this.fail(
        origin,
        contextError(
          "E_COMPACT_CONTINUATION_INVALID",
          `Continuation must be ${thresholds.minContinuationChars}..${thresholds.maxContinuationChars} chars without control markers`,
        ),
      );
    }

    let summaryTokens = estimator.countText(continuation);
    for (const text of summaryTexts) summaryTokens += estimator.countText(text);
    const postLimit = budget * (1 - thresholds.workspaceFloorPct);
    if (summaryTokens > postLimit) {
      return this.fail(
        origin,
        contextError(
          "E_COMPACT_WORKSPACE_LOW",
          `Compaction would keep only ${Math.round((summaryTokens / budget) * 100)}% of the budget used; ` +
            `at least ${Math.round(thresholds.workspaceFloorPct * 100)}% must stay free`,
        ),
      );
    }

    const checkpoints = await this.deps.store.readCheckpoints();
    const compactIndex = (checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].compactIndex : 0) + 1;
    const checkpointId = `cp-${String(compactIndex).padStart(3, "0")}`;

    try {
      await this.deps.store.writeArchive(checkpointId, candidates);
    } catch (error) {
      return this.fail(origin, toToolsFailure(error));
    }

    const markerId = this.deps.log.ids.next("compact_marker");
    const compactContextId = this.deps.log.ids.next("compact_context");
    const contextId = allocateContextId();
    const entriesById = new Map(candidates.map((entry) => [entry.id, entry]));

    const summaryEntries = ranges.map((range, index) => {
      const summaryId = this.deps.log.ids.next("summary");
      const coveredRefs = range.entryIds
        .map((id) => entriesById.get(id)?.meta?.["msgRef"])
        .filter((ref): ref is string => typeof ref === "string" && ref.length > 0);
      return createSummary(
        summaryId,
        currentTurn,
        checkpointId,
        summaryTexts[index],
        range.entryIds,
        coveredRefs,
        1,
      );
    });

    const compactContextText =
      `[Compressed conversation section]\n` +
      `Earlier turns were compressed into ${summaryEntries.length} summary message(s). ` +
      `The originals remain in the archive and can be retrieved with search_context.`;

    // 4) 追加 marker/context/summary，并给被覆盖条目打 archived；
    // 5) flush 后再写 checkpoint（提交点，I-5）。
    this.deps.log.appendMany([
      createCompactMarker(markerId, currentTurn, automatic ? "auto_compact" : "context_reset"),
      createCompactContext(compactContextId, currentTurn, checkpointId, compactContextText),
      ...summaryEntries,
    ]);
    this.deps.log.patchFlags(
      candidates.map((entry) => entry.id),
      { archived: true },
    );

    try {
      await this.deps.log.flush();
      await this.deps.store.append([{
        v: 1,
        seq: this.deps.log.allocateSeq(),
        op: "checkpoint",
        checkpoint: {
          checkpointId,
          archiveFile: `${checkpointId}.jsonl`,
          archiveIndexFile: `${checkpointId}.meta.json`,
          compactIndex,
          scenario: origin,
          markerId,
          contextId,
        },
      }]);
    } catch (error) {
      return this.fail(origin, toToolsFailure(error));
    }

    if (automatic) {
      this.autoCounts.set(currentTurn, (this.autoCounts.get(currentTurn) ?? 0) + 1);
    }

    this.deps.events?.emit({
      type: "compact_commit",
      checkpointId,
      compactIndex,
      coveredEntries: candidates.length,
      summaryEntries: summaryEntries.length,
    });

    return {
      status: "committed",
      checkpointId,
      compactIndex,
      coveredEntries: candidates.length,
      summaryEntries: summaryEntries.length,
      postTokens: summaryTokens,
    };
  }

  private skip(origin: CompactOrigin, reason: CompactResult extends { status: "skipped"; reason: infer R } ? R : string): CompactResult {
    this.deps.events?.emit({ type: "compact_skipped", origin, reason: String(reason) });
    return { status: "skipped", reason: reason as never };
  }

  private fail(origin: CompactOrigin, error: ToolsResult<string>): CompactResult {
    this.deps.events?.emit({ type: "compact_failed", origin, error });
    return { status: "failed", error };
  }
}
