// 压缩阈值：唯一来源是 env.ts，本模块只负责组装与校验覆盖值。
import {
  COMPACT_MAX_AUTO_PER_TURN,
  COMPACT_MAX_CONTINUATION_CHARS,
  COMPACT_MAX_PHASE_ROUNDS,
  COMPACT_MAX_SUMMARY_CHARS,
  COMPACT_MIN_CONTINUATION_CHARS,
  COMPACT_TRIGGER_PCT,
  COMPACT_WORKSPACE_FLOOR_PCT,
} from "../../env.js";
import { contextError } from "../error.js";

export interface CompactThresholds {
  triggerPct: number;
  workspaceFloorPct: number;
  maxAutoPerTurn: number;
  maxPhaseRounds: number;
  maxSummaryChars: number;
  minContinuationChars: number;
  maxContinuationChars: number;
}

export const DEFAULT_THRESHOLDS: CompactThresholds = {
  triggerPct: COMPACT_TRIGGER_PCT,
  workspaceFloorPct: COMPACT_WORKSPACE_FLOOR_PCT,
  maxAutoPerTurn: COMPACT_MAX_AUTO_PER_TURN,
  maxPhaseRounds: COMPACT_MAX_PHASE_ROUNDS,
  maxSummaryChars: COMPACT_MAX_SUMMARY_CHARS,
  minContinuationChars: COMPACT_MIN_CONTINUATION_CHARS,
  maxContinuationChars: COMPACT_MAX_CONTINUATION_CHARS,
};

export function resolveThresholds(overrides?: Partial<CompactThresholds>): CompactThresholds {
  const merged = { ...DEFAULT_THRESHOLDS, ...overrides };

  const invalid = (field: string, value: number, rule: string): never => {
    throw contextError(
      "E_CONTEXT_BUDGET_INVALID",
      `Invalid compact threshold ${field}=${String(value)}: ${rule}`,
    );
  };

  if (!(merged.triggerPct > 0 && merged.triggerPct <= 1)) invalid("triggerPct", merged.triggerPct, "expected (0, 1]");
  if (!(merged.workspaceFloorPct >= 0 && merged.workspaceFloorPct < 1)) {
    invalid("workspaceFloorPct", merged.workspaceFloorPct, "expected [0, 1)");
  }
  if (!Number.isInteger(merged.maxAutoPerTurn) || merged.maxAutoPerTurn < 1) {
    invalid("maxAutoPerTurn", merged.maxAutoPerTurn, "expected positive integer");
  }
  if (!Number.isInteger(merged.maxPhaseRounds) || merged.maxPhaseRounds < 1) {
    invalid("maxPhaseRounds", merged.maxPhaseRounds, "expected positive integer");
  }
  if (!Number.isInteger(merged.maxSummaryChars) || merged.maxSummaryChars < 1) {
    invalid("maxSummaryChars", merged.maxSummaryChars, "expected positive integer");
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
  return merged;
}
