// 压缩流程的公共类型：范围、摘要阶段输入输出、提交结果与依赖。
import type { ToolsResult } from "../../error/base.js";
import type { TokenEstimator } from "../token.js";
import type { ContextEmitter } from "../events.js";
import type { ContextLog } from "../log.js";
import type { ContextManager } from "../manager.js";
import type { ContextStore } from "../storage/store.js";
import type { CompactThresholds } from "./threshold.js";

export type CompactOrigin = "auto" | "manual" | "before_turn" | "mid_turn";

export interface CompactRange {
  // 在整个候选序列里的序号（分批调用时用它对回原 range）。
  index: number;
  startEntryId: string;
  endEntryId: string;
  entryIds: readonly string[];
  text: string;
  tokenEstimate: number;
}

export interface SummarizeRequest {
  // 本批第一个 range 在候选序列里的序号；SummarizeRange.rangeIndex 相对本批。
  rangeOffset: number;
  ranges: readonly CompactRange[];
  turnIndex: number;
  maxSummaryChars: number;
}

export interface SummarizeRange {
  rangeIndex: number;
  text: string;
  topic?: string;
}

export interface SummarizeResult {
  summaries: readonly SummarizeRange[];
  continuation: string;
}

export type SummarizeFn = (request: SummarizeRequest) => Promise<SummarizeResult>;

export interface CompactDeps {
  log: ContextLog;
  store: ContextStore;
  manager: ContextManager;
  summarize: SummarizeFn;
  thresholds?: Partial<CompactThresholds>;
  events?: ContextEmitter;
  tokenEstimator?: TokenEstimator;
  preserveRecentMessages?: number;
  preserveRecentTokens?: number;
  protectedTools?: readonly string[];
}

export interface CompactCommitted {
  status: "committed";
  checkpointId: string;
  compactIndex: number;
  coveredEntries: number;
  summaryEntries: number;
  postTokens: number;
}

export type CompactSkipReason =
  | "already_running"
  | "below_threshold"
  | "low_benefit"
  | "no_candidates"
  | "range_too_small"
  | "turn_limit";

export interface CompactSkipped {
  status: "skipped";
  reason: CompactSkipReason;
}

export interface CompactFailed {
  status: "failed";
  error: ToolsResult<string>;
}

export type CompactResult = CompactCommitted | CompactSkipped | CompactFailed;
