// 压缩流程：候选范围 → 摘要阶段 → 校验 → archive → 追加条目 → checkpoint 提交。
// 提交前失败不产生可见修改；checkpoint 写出后视为已提交（见 compaction.md §5/§6）。
import { isToolsFailure, type ToolsResult } from "../../error/base.js";
import { contextError } from "../error.js";
import { createCompactContext, createCompactMarker, createSummary } from "../entry/factories.js";
import type { LogEntry } from "../entry/types.js";
import { defaultTokenEstimator } from "../token.js";
import { isSummary, selectFoldableEntries } from "../window.js";
import { resolveMinPressureBenefit, resolvePressureBand, resolveThresholds } from "./threshold.js";
import type {
  CompactDeps,
  CompactOrigin,
  CompactRange,
  CompactResult,
  SummarizeRange,
  SummarizeResult,
} from "./types.js";

const RANGE_MAX_ENTRIES = 40;
const NO_REPLY = "<NO_REPLY>";
const CONTROL_MARKERS = ["[[", "]]", "<|", "§"];

function toToolsFailure(error: unknown): ToolsResult<string> {
  if (isToolsFailure(error as ToolsResult<string>)) {
    return error as ToolsResult<string>;
  }
  return contextError("E_COMPACT_UNKNOWN", error instanceof Error ? error.message : String(error), error);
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

// topic 只做检索标签，不参与投影，因此这里只做「去空白 + 截断」：
// 模型偶尔会写一整段，进 meta 会让 meta.json 与检索文档都失控。
function normalizeTopic(topic: string | undefined): string | undefined {
  if (typeof topic !== "string") return undefined;
  const trimmed = topic.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, 120);
}

// 续接说明与摘要一起写进 compact_context：它既是给模型的「往下做什么」，
// 也真实占用活动窗口，所以 postTokens 必须把它算进去（旧版只算不进日志，两头都不对）。
function buildCompactContextText(summaryCount: number, continuation: string): string {
  return (
    `[Compressed conversation section]\n` +
    `Earlier turns were compressed into ${summaryCount} summary message(s). ` +
    `The originals remain in the archive and can be retrieved with search_context.\n\n` +
    continuation
  );
}

// 嵌套压缩的层数：被覆盖条目里若有上一轮摘要，本次摘要就是它的下一层。
// 深度只用于诊断与检索排序，不影响覆盖展开（覆盖展开按 coveredEntryIds 递归，不依赖深度）。
function resolveSummaryDepth(covered: readonly LogEntry[]): number {
  let depth = 0;
  for (const entry of covered) {
    if (!isSummary(entry)) continue;
    depth = Math.max(depth, entry.content.summaryDepth);
  }
  return depth + 1;
}

// 压缩产生的 contextId 用 checkpoint 序号派生：单调、天然唯一，
// 不依赖 16 位随机空间（旧实现 65536 个槽位，长会话里有生日碰撞风险）。
function allocateContextId(compactIndex: number): string {
  return `§${compactIndex.toString(16).padStart(4, "0")}§`;
}

export class CompactFlow {
  private running = false;
  // 只在当前 turn 内计数：换 turn 归零，构造上即有界（旧版 Map 会随会话线性增长）。
  private autoTurn = -1;
  private autoCount = 0;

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

    // 分带判定：低压带不压缩；高压带要求收益门槛；紧急带跳过收益门槛。
    // turn 上限两个带都保留——它是「压缩是否真的在起作用」的安全阀，
    // 不是节拍：已达上限仍停在紧急带说明压缩救不回来，再试也不会更好。
    const band = resolvePressureBand(totalTokens, budget, thresholds);
    if (automatic && band === "low") {
      return this.skip(origin, "below_threshold");
    }
    if (automatic) {
      const used = this.autoTurn === currentTurn ? this.autoCount : 0;
      if (used >= thresholds.maxAutoPerTurn) {
        return this.skip(origin, "turn_limit");
      }
    }

    const candidates = selectFoldableEntries(entries, {
      preserveRecentMessages: this.deps.preserveRecentMessages,
      preserveRecentTokens: this.deps.preserveRecentTokens,
      protectedTools: this.deps.protectedTools,
      estimator,
    });

    if (candidates.length === 0) {
      return this.skip(origin, "no_candidates");
    }

    const ranges: CompactRange[] = [];
    // 折叠前这批候选占用的 token：收益门槛用它对比折叠后的摘要占用。
    let pendingTokens = 0;
    for (let start = 0; start < candidates.length; start += RANGE_MAX_ENTRIES) {
      const chunk = candidates.slice(start, start + RANGE_MAX_ENTRIES);
      let tokenEstimate = 0;
      for (const entry of chunk) tokenEstimate += estimator.estimateEntry(entry);
      pendingTokens += tokenEstimate;
      ranges.push({
        startEntryId: chunk[0].id,
        endEntryId: chunk[chunk.length - 1].id,
        entryIds: chunk.map((entry) => entry.id),
        text: chunk.map(renderEntry).join("\n\n"),
        tokenEstimate,
      });
    }

    // manual 的最小压缩量门槛（对齐 billion-context 的 compress.minCompressRange）：
    // 正文太小时折叠掉的那点内容还不够抵消一条摘要，压了等于白烧一次模型请求。
    // 只对 manual 生效：高压带已有更强的收益门槛，紧急带必须能就地压缩。
    const rangeChars = ranges.reduce((sum, range) => sum + range.text.length, 0);
    if (!automatic && thresholds.minRangeChars > 0 && rangeChars < thresholds.minRangeChars) {
      return this.skip(origin, "range_too_small");
    }

    // 高压带的收益上限预判：候选总量本身就不足门槛时，调用摘要是纯浪费一次模型请求。
    // 这是「连上限都够不上」的判断，不会误杀（回收量只会更小）；调用之后仍要做一次
    // 真实收益检查，因为实际摘要可能写得很长。
    if (automatic && band === "pressure" && pendingTokens < resolveMinPressureBenefit(budget, thresholds)) {
      return this.skip(origin, "low_benefit");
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

    const summaryByRange = new Map<number, SummarizeRange>();
    for (const item of summarized.summaries) {
      if (!Number.isInteger(item.rangeIndex) || item.rangeIndex < 0 || item.rangeIndex >= ranges.length) continue;
      summaryByRange.set(item.rangeIndex, item);
    }
    const summaryTexts = ranges.map((_, index) => (summaryByRange.get(index)?.text ?? "").trim());
    // 下限与上限一起校验：没有下限时一个字符的摘要也算「压缩完成」，
    // 折叠掉几千 token 的正文只换回一行字，等于静默丢内容。
    if (
      !summaryTexts.every(
        (text) =>
          text.length >= thresholds.minSummaryChars && text.length <= thresholds.maxSummaryChars,
      )
    ) {
      const tooShort = summaryTexts.filter((text) => text.length < thresholds.minSummaryChars).length;
      return this.fail(
        origin,
        contextError(
          "E_COMPACT_NO_REDUCTION",
          tooShort > 0
            ? `${tooShort} of ${ranges.length} summary(s) shorter than ${thresholds.minSummaryChars} chars`
            : `Summaries must cover all ${ranges.length} range(s) and stay within ${thresholds.maxSummaryChars} chars`,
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

    const compactContextText = buildCompactContextText(ranges.length, continuation);
    // postTokens 只统计真正写进活动窗口的文本：摘要 + compact_context。
    // 旧版把 continuation 单独算进占用却不落盘，等于虚报占用去触发 workspace-low。
    let postTokens = estimator.countText(compactContextText);
    for (const text of summaryTexts) postTokens += estimator.countText(text);

    // 高压带的收益门槛（bili 的 minPressureBenefit）：本次折叠至少能回收
    // 「预算的 1%，至多 5000 token」才提交。否则「把等大的 summary 再摘要一次」
    // 会成功提交却不减少占用，下一轮又因同样的用量触发，形成零收益循环（#198）。
    // 紧急带不做这个判断：快爆了的时候，回收一点是一点。
    if (automatic && band === "pressure") {
      const minBenefit = resolveMinPressureBenefit(budget, thresholds);
      const reclaimed = pendingTokens - postTokens;
      if (reclaimed < minBenefit) {
        return this.skip(origin, "low_benefit");
      }
    }

    const postLimit = budget * (1 - thresholds.workspaceFloorPct);
    if (postTokens > postLimit) {
      return this.fail(
        origin,
        contextError(
          "E_COMPACT_WORKSPACE_LOW",
          `Compaction would keep only ${Math.round((postTokens / budget) * 100)}% of the budget used; ` +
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
    const contextId = allocateContextId(compactIndex);
    const entriesById = new Map(candidates.map((entry) => [entry.id, entry]));

    const summaryEntries = ranges.map((range, index) => {
      const summaryId = this.deps.log.ids.next("summary");
      const coveredRefs = range.entryIds
        .map((id) => entriesById.get(id)?.meta?.["msgRef"])
        .filter((ref): ref is string => typeof ref === "string" && ref.length > 0);
      const coveredEntries = range.entryIds
        .map((id) => entriesById.get(id))
        .filter((entry): entry is LogEntry => entry !== undefined);
      // topic 是模型的自然语言标签（一句「这段在谈什么」），进 meta 而不是正文：
      // 正文要逐字节稳定（C-2），而 topic 只服务检索排序，不进 wire。
      return createSummary(
        summaryId,
        currentTurn,
        checkpointId,
        summaryTexts[index],
        range.entryIds,
        coveredRefs,
        resolveSummaryDepth(coveredEntries),
        normalizeTopic(summaryByRange.get(index)?.topic),
      );
    });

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
      this.autoCount = (this.autoTurn === currentTurn ? this.autoCount : 0) + 1;
      this.autoTurn = currentTurn;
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
      postTokens,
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
