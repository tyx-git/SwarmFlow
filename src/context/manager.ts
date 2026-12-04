// 预算计算：模型窗口 × settings 百分比，决定何时需要压缩。
// 预算无效（缺 context_length、百分比越界、扣完输出为负）时抛 DataCode.ContextBudgetInvalid。
import { DataCode } from "../error/base.js";
import { contextError } from "./error.js";
import { DEFAULT_THRESHOLDS, resolvePressureBand, type CompactThresholds } from "./compact/threshold.js";

export interface ModelBudgetConfig {
  context_length?: number;
  max_output_tokens?: number;
}

export interface ContextManagerDeps {
  getModelConfig(): ModelBudgetConfig | null;
  getBudgetPercent(): number;
  getBudgetMode?(): "effective" | "full";
}

export interface ContextBudgetInfo {
  budget: number;
  fullContext: boolean;
  effectiveContextLength: number;
}

export interface CompactCheck {
  compactNeeded: boolean;
  scenario: "before_turn" | "mid_turn";
}

export class ContextManager {
  private percentOverride: number | undefined;
  private modeOverride: "effective" | "full" | undefined;

  constructor(
    private readonly deps: ContextManagerDeps,
    private readonly thresholds: CompactThresholds = DEFAULT_THRESHOLDS,
  ) {}

  setBudgetPercent(percent: number): void {
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) {
      throw contextError(DataCode.ContextBudgetInvalid, `context_budget_percent must be 1..100, got ${String(percent)}`);
    }
    this.percentOverride = percent;
  }

  setBudgetMode(mode: "effective" | "full"): void {
    this.modeOverride = mode;
  }

  budgetInfo(): ContextBudgetInfo {
    const model = this.deps.getModelConfig();
    const contextLength = model?.context_length;
    const percent = this.percentOverride ?? this.deps.getBudgetPercent();
    const mode = this.modeOverride ?? this.deps.getBudgetMode?.() ?? "effective";

    if (!Number.isFinite(percent) || percent < 1 || percent > 100) {
      throw contextError(DataCode.ContextBudgetInvalid, `context_budget_percent must be 1..100, got ${String(percent)}`);
    }
    if (typeof contextLength !== "number" || !Number.isFinite(contextLength) || contextLength <= 0) {
      throw contextError(
        DataCode.ContextBudgetInvalid,
        "Model context_length is missing or invalid; cannot compute a context budget",
      );
    }

    const effectiveContextLength = Math.round((contextLength * percent) / 100);
    const budget =
      mode === "full"
        ? effectiveContextLength
        : effectiveContextLength - (model?.max_output_tokens ?? 0);

    if (!Number.isFinite(budget) || budget <= 0) {
      throw contextError(
        DataCode.ContextBudgetInvalid,
        `Computed context budget is not positive (effective=${effectiveContextLength}, max_output=${String(model?.max_output_tokens ?? 0)})`,
      );
    }

    return { budget, fullContext: mode === "full", effectiveContextLength };
  }

  // 返回闭包：调用方在每次 provider 响应后用它判断是否需要 mid_turn 压缩。
  // 与 CompactFlow 共用同一套分带：低压不压、高压要看收益、紧急不看。
  buildCompactCheck(): (inputTokens: number, outputTokens: number, hasToolCalls: boolean) => CompactCheck {
    const { budget } = this.budgetInfo();
    return (inputTokens, outputTokens, hasToolCalls) => {
      const band = resolvePressureBand(inputTokens + outputTokens, budget, this.thresholds);
      return {
        compactNeeded: hasToolCalls && band !== "low",
        scenario: hasToolCalls ? "mid_turn" : "before_turn",
      };
    };
  }
}
