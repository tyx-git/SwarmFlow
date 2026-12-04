// 压缩阈值：唯一来源是 env.ts，本模块只负责组装与校验覆盖值。
//
// 阈值分带（对齐 billion-context 的 nudge 设计）：
//   低压带 [0, pressurePct)            —— 不压缩
//   高压带 [pressurePct, emergencyPct) —— 压缩，但要求本次能回收够多（收益门槛）
//   紧急带 [emergencyPct, 1]           —— 压缩，跳过收益门槛与 turn 节拍
// 单一 triggerPct 的问题：它无法区分「刚到线、压了也回收不了多少」与「快爆了、
// 压多少都行」，结果是前者空转（零收益循环）或后者被节拍挡住。
import {
  COMPACT_EMERGENCY_PCT,
  COMPACT_MAX_AUTO_PER_TURN,
  COMPACT_MAX_CONTINUATION_CHARS,
  COMPACT_MAX_PHASE_ROUNDS,
  COMPACT_MAX_SUMMARY_CHARS,
  COMPACT_MIN_CONTINUATION_CHARS,
  COMPACT_MIN_PRESSURE_BENEFIT_CAP_TOKENS,
  COMPACT_MIN_PRESSURE_BENEFIT_RATIO,
  COMPACT_MIN_RANGE_CHARS,
  COMPACT_MIN_SUMMARY_CHARS,
  COMPACT_PRESSURE_PCT,
  COMPACT_SUMMARY_CALL_CHARS,
  COMPACT_WORKSPACE_FLOOR_PCT,
} from "../../env.js";
import { DataCode } from "../../error/base.js";
import { contextError } from "../error.js";

export interface CompactThresholds {
  // 高压带起点：usage >= pressurePct 才允许自动压缩。
  pressurePct: number;
  // 紧急带起点：usage >= emergencyPct 时跳过收益门槛与 turn 节拍。
  emergencyPct: number;
  // 高压带的收益门槛：max(minPressureBenefitCap, budget * minPressureBenefitRatio)。
  minPressureBenefitRatio: number;
  minPressureBenefitCap: number;
  workspaceFloorPct: number;
  maxAutoPerTurn: number;
  // 一批候选正文的字符下限：低于它不值得为压缩调一次摘要（只对 manual 生效）。
  minRangeChars: number;
  // 单条摘要的字符下限：低于它视为没有真正压缩。
  minSummaryChars: number;
  maxSummaryChars: number;
  minContinuationChars: number;
  maxContinuationChars: number;
  // 单次摘要请求的正文上限（字符）：超过就分批调用。
  summaryCallChars: number;
  // 单次压缩最多调几轮摘要。
  maxPhaseRounds: number;
}

export const DEFAULT_THRESHOLDS: CompactThresholds = {
  pressurePct: COMPACT_PRESSURE_PCT,
  emergencyPct: COMPACT_EMERGENCY_PCT,
  minPressureBenefitRatio: COMPACT_MIN_PRESSURE_BENEFIT_RATIO,
  minPressureBenefitCap: COMPACT_MIN_PRESSURE_BENEFIT_CAP_TOKENS,
  workspaceFloorPct: COMPACT_WORKSPACE_FLOOR_PCT,
  maxAutoPerTurn: COMPACT_MAX_AUTO_PER_TURN,
  minRangeChars: COMPACT_MIN_RANGE_CHARS,
  minSummaryChars: COMPACT_MIN_SUMMARY_CHARS,
  maxSummaryChars: COMPACT_MAX_SUMMARY_CHARS,
  minContinuationChars: COMPACT_MIN_CONTINUATION_CHARS,
  maxContinuationChars: COMPACT_MAX_CONTINUATION_CHARS,
  summaryCallChars: COMPACT_SUMMARY_CALL_CHARS,
  maxPhaseRounds: COMPACT_MAX_PHASE_ROUNDS,
};

export type PressureBand = "low" | "pressure" | "emergency";

// 按当前用量判定落在哪个带。budget <= 0 时视为低压带（预算无效由 manager 报错）。
export function resolvePressureBand(
  totalTokens: number,
  budget: number,
  thresholds: CompactThresholds,
): PressureBand {
  if (!(budget > 0)) return "low";
  const usage = totalTokens / budget;
  if (usage >= thresholds.emergencyPct) return "emergency";
  if (usage >= thresholds.pressurePct) return "pressure";
  return "low";
}

// 高压带要求本次至少能回收这么多 token 才值得压缩。
// 紧急带返回 0（不做收益判断）。
export function resolveMinPressureBenefit(budget: number, thresholds: CompactThresholds): number {
  if (!(budget > 0)) return 0;
  return Math.max(
    thresholds.minPressureBenefitCap,
    Math.round(budget * thresholds.minPressureBenefitRatio),
  );
}

export function resolveThresholds(overrides?: Partial<CompactThresholds>): CompactThresholds {
  const merged = { ...DEFAULT_THRESHOLDS, ...overrides };

  const invalid = (field: string, value: number, rule: string): never => {
    throw contextError(
      DataCode.ContextBudgetInvalid,
      `Invalid compact threshold ${field}=${String(value)}: ${rule}`,
    );
  };

  if (!(merged.pressurePct > 0 && merged.pressurePct <= 1)) {
    invalid("pressurePct", merged.pressurePct, "expected (0, 1]");
  }
  if (!(merged.emergencyPct > 0 && merged.emergencyPct <= 1)) {
    invalid("emergencyPct", merged.emergencyPct, "expected (0, 1]");
  }
  // 分带必须单调：低压 < 高压 <= 紧急。写反会让紧急带永不触发或提前触发。
  if (!(merged.pressurePct <= merged.emergencyPct)) {
    invalid(
      "emergencyPct",
      merged.emergencyPct,
      `expected >= pressurePct (${String(merged.pressurePct)})`,
    );
  }
  if (!(merged.minPressureBenefitRatio >= 0 && merged.minPressureBenefitRatio < 1)) {
    invalid("minPressureBenefitRatio", merged.minPressureBenefitRatio, "expected [0, 1)");
  }
  if (!Number.isInteger(merged.minPressureBenefitCap) || merged.minPressureBenefitCap < 0) {
    invalid("minPressureBenefitCap", merged.minPressureBenefitCap, "expected non-negative integer");
  }
  if (!(merged.workspaceFloorPct >= 0 && merged.workspaceFloorPct < 1)) {
    invalid("workspaceFloorPct", merged.workspaceFloorPct, "expected [0, 1)");
  }
  if (!Number.isInteger(merged.maxAutoPerTurn) || merged.maxAutoPerTurn < 1) {
    invalid("maxAutoPerTurn", merged.maxAutoPerTurn, "expected positive integer");
  }
  // 0 表示关闭门槛；负数没有意义。
  if (!Number.isInteger(merged.minRangeChars) || merged.minRangeChars < 0) {
    invalid("minRangeChars", merged.minRangeChars, "expected non-negative integer");
  }
  if (!Number.isInteger(merged.minSummaryChars) || merged.minSummaryChars < 1) {
    invalid("minSummaryChars", merged.minSummaryChars, "expected positive integer");
  }
  if (!Number.isInteger(merged.maxSummaryChars) || merged.maxSummaryChars < 1) {
    invalid("maxSummaryChars", merged.maxSummaryChars, "expected positive integer");
  }
  // 上下限必须单调：写反会让所有摘要都被判为长度非法，压缩永远无法提交。
  if (!(merged.minSummaryChars <= merged.maxSummaryChars)) {
    invalid(
      "minSummaryChars",
      merged.minSummaryChars,
      `expected <= maxSummaryChars (${String(merged.maxSummaryChars)})`,
    );
  }
  if (
    !Number.isInteger(merged.minContinuationChars) ||
    !Number.isInteger(merged.maxContinuationChars) ||
    merged.minContinuationChars < 0 ||
    merged.maxContinuationChars < merged.minContinuationChars
  ) {
    invalid(
      "continuationChars",
      merged.maxContinuationChars,
      "expected 0 <= min <= max",
    );
  }
  // 分批参数：正文上限必须为正，否则每个 range 都超过上限、每轮只折一条。
  if (!Number.isInteger(merged.summaryCallChars) || merged.summaryCallChars < 1) {
    invalid("summaryCallChars", merged.summaryCallChars, "expected positive integer");
  }
  if (!Number.isInteger(merged.maxPhaseRounds) || merged.maxPhaseRounds < 1) {
    invalid("maxPhaseRounds", merged.maxPhaseRounds, "expected positive integer");
  }
  return merged;
}
