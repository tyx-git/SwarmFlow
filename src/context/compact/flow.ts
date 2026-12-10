// 压缩流程：候选范围 → 摘要阶段 → 校验 → archive → 追加条目 → checkpoint 提交。
// 提交前失败不产生可见修改；checkpoint 写出后视为已提交（见 compaction.md §5/§6）。
import { DataCode, isDataFailure, type DataResult } from "../../error/base.js";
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

function toToolsFailure(error: unknown): DataResult<string> {
  if (isDataFailure(error as DataResult<string>)) {
    return error as DataResult<string>;
  }
  return contextError(DataCode.CompactUnknown, error instanceof Error ? error.message : String(error), error);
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
        index: ranges.length,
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

    // 分批摘要：单次请求塞进整个候选历史，既会被上游按输出上限截断，
    // 也会让模型在长输入里丢掉细节。每轮只折叠「已经拿到合格摘要」的前缀，
    // 后面那些留到下一轮——轮数上限防止模型反复失败时空转。
    const batches: CompactRange[][] = [];
    let batch: CompactRange[] = [];
    let batchChars = 0;
    for (const range of ranges) {
      if (batch.length > 0 && batchChars + range.text.length > thresholds.summaryCallChars) {
        batches.push(batch);
        batch = [];
        batchChars = 0;
      }
      batch.push(range);
      batchChars += range.text.length;
    }
    if (batch.length > 0) batches.push(batch);

    const summaryByRange = new Map<number, SummarizeRange>();
    let continuation = "";
    let calls = 0;
    for (const current of batches) {
      if (calls >= thresholds.maxPhaseRounds) break;
      calls += 1;
      let summarized: SummarizeResult;
      try {
        summarized = await this.deps.summarize({
          rangeOffset: current[0].index,
          ranges: current,
          turnIndex: currentTurn,
          maxSummaryChars: thresholds.maxSummaryChars,
        });
      } catch (error) {
        // 已经拿到的摘要仍然可以折叠：失败只意味着这一批及之后留到下一轮。
        if (summaryByRange.size === 0) return this.fail(origin, toToolsFailure(error));
        break;
      }
      for (const item of summarized.summaries) {
        const index = current[0].index + item.rangeIndex;
        if (!Number.isInteger(item.rangeIndex) || item.rangeIndex < 0 || item.rangeIndex >= current.length) {
          continue;
        }
        summaryByRange.set(index, item);
      }
      continuation = summarized.continuation.trim();
      // 前缀原则：本批出现空洞就停在这里，不越过未摘要的 range 继续折叠。
      if (!current.every((range) => summaryByRange.has(range.index))) break;
    }

    // 只折叠有合格摘要的连续前缀——空洞之后的 range 原样留在窗口里。
    const folded: CompactRange[] = [];
    for (const range of ranges) {
      const text = summaryByRange.get(range.index)?.text.trim() ?? "";
      if (text.length === 0) break;
      folded.push(range);
    }
    const summaryTexts = folded.map((range) => summaryByRange.get(range.index)?.text.trim() ?? "");
    if (folded.length === 0) {
      return this.fail(origin, contextError(DataCode.CompactNoReduction, `No usable summary among ${String(ranges.length)} range(s)`));
    }
    // 只有折叠掉的那部分参与收益计算：留下的 range 仍在窗口里占用预算。
    const foldedTokens = folded.reduce((sum, range) => sum + range.tokenEstimate, 0);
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
          DataCode.CompactNoReduction,
          tooShort > 0
            ? `${tooShort} of ${folded.length} summary(s) shorter than ${thresholds.minSummaryChars} chars`
            : `Summaries must cover all ${folded.length} range(s) and stay within ${thresholds.maxSummaryChars} chars`,
        ),
      );
    }

    if (
      continuation.length < thresholds.minContinuationChars ||
      continuation.length > thresholds.maxContinuationChars ||
      continuation === NO_REPLY ||
      looksLikeControlMarker(continuation)
    ) {
      return this.fail(
        origin,
        contextError(
          DataCode.CompactContinuationInvalid,
          `Continuation must be ${thresholds.minContinuationChars}..${thresholds.maxContinuationChars} chars without control markers`,
        ),
      );
    }

    const compactContextText = buildCompactContextText(folded.length, continuation);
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
      const reclaimed = foldedTokens - postTokens;
      if (reclaimed < minBenefit) {
        return this.skip(origin, "low_benefit");
      }
    }

    const postLimit = budget * (1 - thresholds.workspaceFloorPct);
    if (postTokens > postLimit) {
      return this.fail(
        origin,
        contextError(
          DataCode.CompactWorkspaceLow,
          `Compaction would keep only ${Math.round((postTokens / budget) * 100)}% of the budget used; ` +
            `at least ${Math.round(thresholds.workspaceFloorPct * 100)}% must stay free`,
        ),
      );
    }

    const checkpoints = await this.deps.store.readCheckpoints();
    const compactIndex = (checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].compactIndex : 0) + 1;
    const checkpointId = `cp-${String(compactIndex).padStart(3, "0")}`;

    try {
      await this.deps.store.writeArchive(
        checkpointId,
        folded.flatMap((range) =>
          range.entryIds
            .map((id) => candidates.find((entry) => entry.id === id))
            .filter((entry): entry is LogEntry => entry !== undefined),
        ),
      );
    } catch (error) {
      return this.fail(origin, toToolsFailure(error));
    }

    const markerId = this.deps.log.ids.next("compact_marker");
    const compactContextId = this.deps.log.ids.next("compact_context");
    const contextId = allocateContextId(compactIndex);
    const entriesById = new Map(candidates.map((entry) => [entry.id, entry]));

    const summaryEntries = folded.map((range, index) => {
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
        normalizeTopic(summaryByRange.get(range.index)?.topic),
      );
    });

    // 只有折叠掉的那些条目被归档、被打 archived：留到下一轮的 range 必须原样可见。
    const coveredIds = folded.flatMap((range) => range.entryIds);
    // 4) marker/context/summary、归档标记与提交点在同一次 append 里落盘（I-5/I-19）。
    // 分成几步写就会停在半截：摘要进了日志、提交点没进，装载时那条折叠变成孤儿。
    try {
      await this.deps.log.commitCompaction({
        entries: [
          createCompactMarker(markerId, currentTurn, automatic ? "auto_compact" : "context_reset"),
          createCompactContext(compactContextId, currentTurn, checkpointId, compactContextText),
          ...summaryEntries,
        ],
        archivedIds: coveredIds,
        checkpoint: {
          checkpointId,
          archiveFile: `${checkpointId}.jsonl`,
          archiveIndexFile: `${checkpointId}.meta.json`,
          compactIndex,
          scenario: origin,
          markerId,
          contextId,
        },
      });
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
      coveredEntries: coveredIds.length,
      summaryEntries: summaryEntries.length,
      postTokens,
    });

    return {
      status: "committed",
      checkpointId,
      compactIndex,
      coveredEntries: coveredIds.length,
      summaryEntries: summaryEntries.length,
      postTokens,
    };
  }

  private skip(origin: CompactOrigin, reason: CompactResult extends { status: "skipped"; reason: infer R } ? R : string): CompactResult {
    this.deps.events?.emit({ type: "compact_skipped", origin, reason: String(reason) });
    return { status: "skipped", reason: reason as never };
  }

  private fail(origin: CompactOrigin, error: DataResult<string>): CompactResult {
    this.deps.events?.emit({ type: "compact_failed", origin, error });
    return { status: "failed", error };
  }
}
