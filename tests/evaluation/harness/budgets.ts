import { readJsonFile } from "./dataset.js";

/** `evaluation/budgets.json` 的类型视图与唯一读取入口。 */
export interface Budgets {
  toolAccuracyMin: number;
  toolSuccessRateMin: number;
  recoveryRateMin: number;
  avgStepsMax: number;
  p95StepsMax: number;
  avgDurationMsMax: number;
  loopAvgDurationMsMax: number;
  avgTokensPerTaskMax: number;
  cacheHitRateMin: number;
  compressionRatioMax: number;
  orchestrationSuccessRateMin: number;
  requirementRecallMin: number;
  supersessionAccuracyMin: number;
  objectiveRetentionMin: number;
  contextDriftMax: number;
}

export function loadBudgets(): Budgets {
  return readJsonFile<Budgets>("budgets.json");
}
