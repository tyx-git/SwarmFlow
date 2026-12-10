// 指标计算：只做纯函数，方便单测与报告复用。所有比例的分母为 0 时返回 0，避免 NaN 污染报告。
export interface Distribution {
  count: number;
  min: number;
  mean: number;
  median: number;
  p95: number;
  max: number;
}

export function summarizeDistribution(values: readonly number[]): Distribution {
  if (values.length === 0) {
    return { count: 0, min: 0, mean: 0, median: 0, p95: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return {
    count: sorted.length,
    min: sorted[0],
    mean: sum / sorted.length,
    median,
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

/** 线性插值分位数（与 numpy 默认一致），n=1 时直接返回唯一值。 */
export function quantile(sortedValues: readonly number[], q: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const position = (sortedValues.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedValues[lower];
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (position - lower);
}

export function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

export interface AgentStepMetrics {
  steps: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AgentTaskMetrics extends AgentStepMetrics {
  taskId: string;
  outcome: "success" | "failure";
  failedSteps: number;
  recoveredFailures: number;
  budgetViolations: string[];
}

export interface AgentMetrics {
  taskCount: number;
  successRate: number;
  steps: Distribution;
  avgDurationMs: number;
  totalDurationMs: number;
  avgTokensPerTask: number;
  totalBilledTokens: number;
  cacheHitRate: number;
  toolCallCount: number;
  toolSuccessRate: number;
  recoveryRate: number;
  budgetViolations: string[];
}

/** 摊平成报告表格的一行一个指标：嵌套分布拆成 mean/median/p95/max 四行。 */
export function flattenAgentMetrics(metrics: AgentMetrics): Record<string, number | string | string[]> {
  return {
    taskCount: metrics.taskCount,
    successRate: metrics.successRate,
    avgSteps: metrics.steps.mean,
    medianSteps: metrics.steps.median,
    p95Steps: metrics.steps.p95,
    maxSteps: metrics.steps.max,
    avgDurationMs: metrics.avgDurationMs,
    totalDurationMs: metrics.totalDurationMs,
    avgTokensPerTask: metrics.avgTokensPerTask,
    totalBilledTokens: metrics.totalBilledTokens,
    cacheHitRate: metrics.cacheHitRate,
    toolCallCount: metrics.toolCallCount,
    toolSuccessRate: metrics.toolSuccessRate,
    recoveryRate: metrics.recoveryRate,
    budgetViolations: metrics.budgetViolations,
  };
}

/** 计费口径：cache_read 按折扣价单列，其余（input/output/cache_write）计入消耗。 */
export function billedTokens(tokens: AgentStepMetrics | { inputTokens: number; outputTokens: number; cacheWriteTokens: number }): number {
  return tokens.inputTokens + tokens.outputTokens + tokens.cacheWriteTokens;
}

export function computeAgentMetrics(tasks: readonly AgentTaskMetrics[]): AgentMetrics {
  const steps = summarizeDistribution(tasks.map((task) => task.steps));
  const durations = tasks.map((task) => task.durationMs);
  const totalDurationMs = durations.reduce((total, value) => total + value, 0);
  const totalBilled = tasks.reduce(
    (total, task) => total + billedTokens(task),
    0,
  );
  const cacheRead = tasks.reduce((total, task) => total + task.cacheReadTokens, 0);
  const uncachedInput = tasks.reduce((total, task) => total + task.inputTokens, 0);

  const toolCalls = tasks.reduce((total, task) => total + task.steps, 0);
  const failedSteps = tasks.reduce((total, task) => total + task.failedSteps, 0);
  const recovered = tasks.reduce((total, task) => total + task.recoveredFailures, 0);

  return {
    taskCount: tasks.length,
    successRate: ratio(tasks.filter((task) => task.outcome === "success").length, tasks.length),
    steps,
    avgDurationMs: ratio(totalDurationMs, tasks.length),
    totalDurationMs,
    avgTokensPerTask: ratio(totalBilled, tasks.length),
    totalBilledTokens: totalBilled,
    cacheHitRate: ratio(cacheRead, uncachedInput + cacheRead),
    toolCallCount: toolCalls,
    toolSuccessRate: ratio(toolCalls - failedSteps, toolCalls),
    recoveryRate: ratio(recovered, failedSteps),
    budgetViolations: tasks.flatMap((task) => task.budgetViolations),
  };
}

export interface ToolCaseMetrics {
  total: number;
  matched: number;
  actualSuccess: number;
}

export interface ToolMetrics {
  total: number;
  matched: number;
  accuracy: number;
  toolSuccessRate: number;
  invalidCases: number;
  invalidDetected: number;
  invalidDetectionRate: number;
  repairCases: number;
  repairMatched: number;
  repairRecall: number;
  falseRepairCount: number;
  skipped: number;
}

export function computeToolMetrics(input: {
  // 多步用例没有用例级 expect：它的每一步各有一份期望，故意不计入「非法入参 / 参数修复」
  // 这两类按用例统计的指标，只在 accuracy 里按「全部步骤命中」要求它。
  cases: readonly { id: string; expect?: { stage?: unknown; issuePaths?: unknown; issueCount?: unknown; repairs?: unknown } }[];
  outcomes: readonly { id: string; result: { status: string; repairs?: unknown[] } }[];
  matchedIds: ReadonlySet<string>;
  skipped: number;
}): ToolMetrics {
  const outcomeById = new Map(input.outcomes.map((outcome) => [outcome.id, outcome]));
  const invalidCases = input.cases.filter(
    (testCase) =>
      testCase.expect?.stage !== undefined ||
      testCase.expect?.issuePaths !== undefined ||
      testCase.expect?.issueCount !== undefined,
  );
  const repairCases = input.cases.filter((testCase) => testCase.expect?.repairs !== undefined);

  let falseRepairCount = 0;
  for (const testCase of input.cases) {
    const outcome = outcomeById.get(testCase.id);
    const repaired = (outcome?.result.repairs ?? []).length > 0;
    if (repaired && testCase.expect?.repairs === undefined) falseRepairCount += 1;
  }

  return {
    total: input.cases.length,
    matched: input.matchedIds.size,
    accuracy: ratio(input.matchedIds.size, input.cases.length),
    toolSuccessRate: ratio(
      input.outcomes.filter((outcome) => outcome.result.status === "success").length,
      input.outcomes.length,
    ),
    invalidCases: invalidCases.length,
    invalidDetected: invalidCases.filter((testCase) => input.matchedIds.has(testCase.id)).length,
    invalidDetectionRate: ratio(
      invalidCases.filter((testCase) => input.matchedIds.has(testCase.id)).length,
      invalidCases.length,
    ),
    repairCases: repairCases.length,
    repairMatched: repairCases.filter((testCase) => input.matchedIds.has(testCase.id)).length,
    repairRecall: ratio(
      repairCases.filter((testCase) => input.matchedIds.has(testCase.id)).length,
      repairCases.length,
    ),
    falseRepairCount,
    skipped: input.skipped,
  };
}
