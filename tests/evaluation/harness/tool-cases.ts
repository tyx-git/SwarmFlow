// 工具调用契约评测：把 evaluation/tools/dispatch-cases.jsonl 的每个用例灌进真实的
// ToolDispatcher，取出「模型实际能观测到的字段」与数据集期望逐项比对，
// 并据此统计工具调用准确率、非法调用检出率与参数修复召回率。
import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { SearchDocument, SearchProvider } from "../../../src/context/search.js";
import { PermissionMode } from "../../../src/env.js";
import { DataCode, ok } from "../../../src/error/base.js";
import { getTerminal } from "../../../src/platform/whatshell.js";
import { TOOL_DEFINITIONS } from "../../../src/tools/regtools.js";
import { createToolDispatcher } from "../../../src/tools/tooldispatch.js";
import type {
  InvalidToolCallReport,
  ToolCallRequest,
  ToolDispatchResult,
  ToolValidationIssue,
} from "../../../src/tools/tooldispatch.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../../../src/tools/share/types.js";
import { seedFixtureFiles } from "./workspace.js";

export interface DispatchExpectation {
  status: "success" | "error";
  code?: DataCode;
  stage?: "parse" | "repair" | "validate";
  repairs?: { key: string; kind: string }[];
  issuePaths?: string[];
  issueExpected?: string[];
  issueCount?: number;
  exitCode?: number;
  contextCalls?: number;
  meta?: Record<string, unknown>;
  // 调用之后工作区里这些文件的最终内容；null 表示「不应存在」。
  // 权限拒绝、预检失败、补丁应用失败都靠它证明「零副作用」。
  files?: Record<string, string | null>;
  contentIncludes?: string[];
  contentExcludes?: string[];
  contentOrder?: [string, string][];
}

/** 一次工具调用及其可观测期望。多步用例的每一步都有自己的一份。 */
export interface DispatchStep {
  tool: string;
  arguments: unknown;
  payload?: string;
  expect: DispatchExpectation;
}

export interface DispatchCase {
  id: string;
  requirement?: string;
  notes?: string;
  // 单步用例直接写 tool/arguments/payload/expect；需要跨调用状态的用例改用 steps
  //（后台命令与「占用时再启动」这类契约靠一次调用表达不出来）。
  tool?: string;
  arguments?: unknown;
  payload?: string;
  steps?: DispatchStep[];
  permissionMode: PermissionMode;
  supportsMultimodal?: boolean;
  provider?: false;
  providerError?: boolean;
  requires?: "shell";
  documents?: SearchDocument[];
  expect?: DispatchExpectation;
}

export interface DispatchOutcome {
  id: string;
  stepIndex: number;
  toolCallId: string;
  result: ToolDispatchResult;
  report: InvalidToolCallReport | null;
  contextCalls: number;
  content: string;
  files: Record<string, string | null>;
}

/** 把两种写法归一化成步骤列表；缺字段是数据集笔误，直接报出来。 */
export function caseSteps(testCase: DispatchCase): DispatchStep[] {
  if (testCase.steps !== undefined) return testCase.steps;
  if (testCase.tool === undefined || testCase.expect === undefined) {
    throw new Error(`case '${testCase.id}' must declare either tool+expect or steps`);
  }
  return [
    {
      tool: testCase.tool,
      arguments: testCase.arguments,
      ...(testCase.payload === undefined ? {} : { payload: testCase.payload }),
      expect: testCase.expect,
    },
  ];
}

interface ProbeArrayInput {
  id: string;
  tags: string[];
}

// 真实工具没有数组参数，dispatcher 里「修复成功 / 修复后仍非法」两个分支只能靠
// 受控 schema 稳定覆盖；这个探针工具只做回显，不参与任何文件操作。
const PROBE_ARRAY_TOOL: ToolDefinition<ProbeArrayInput> = {
  name: "probe_array",
  description: "Evaluation probe: echoes the repaired string array back as comma-joined text.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id", "tags"],
    properties: {
      id: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
    },
  },
  permission: PermissionMode.ReadOnly,
  async execute(input: ProbeArrayInput) {
    return ok<ToolResult>({ content: [{ type: "text", text: input.tags.join(",") }] });
  },
};

export const EVAL_TOOL_DEFINITIONS = [...TOOL_DEFINITIONS, PROBE_ARRAY_TOOL] as const;

export function isShellAvailable(): boolean {
  try {
    getTerminal();
    return true;
  } catch {
    return false;
  }
}

/** 跳过滤掉依赖 shell 的用例后仍可运行的子集。 */
export function runnableCases(cases: readonly DispatchCase[]): DispatchCase[] {
  return cases.filter((testCase) => testCase.requires !== "shell" || isShellAvailable());
}

function renderContent(result: ToolDispatchResult): string {
  return result.content
    .map((block) => (block.type === "text" ? block.text : `[image ${block.mediaType}]`))
    .join("\n");
}

export async function runDispatchCases(
  cases: readonly DispatchCase[],
  options: { workspaceRoot: string },
): Promise<DispatchOutcome[]> {
  const outcomes: DispatchOutcome[] = [];
  for (const testCase of cases) {
    // 每个用例一个全新的工作区：补丁、权限拒绝、预检失败都只影响自己这一格，
    // 用例之间不会互相污染，才能用「文件最终内容」证明零副作用。
    const caseRoot = join(options.workspaceRoot, testCase.id);
    mkdirSync(caseRoot, { recursive: true });
    seedFixtureFiles(caseRoot);

    let contextCalls = 0;
    let report: InvalidToolCallReport | null = null;
    const documents = testCase.documents ?? [];
    const searchContext: SearchProvider | undefined =
      testCase.provider === false
        ? undefined
        : {
            async search() {
              if (testCase.providerError === true) throw new Error("context backend unavailable");
              return documents;
            },
          };
    const dispatcher = createToolDispatcher({
      definitions: EVAL_TOOL_DEFINITIONS,
      permissionMode: testCase.permissionMode,
      getContext: () => {
        contextCalls += 1;
        return {
          workspaceRoot: caseRoot,
          searchContext,
          ...(testCase.supportsMultimodal === undefined
            ? {}
            : { supportsMultimodal: testCase.supportsMultimodal }),
        };
      },
      onInvalidToolCall: (reported) => {
        report = reported;
      },
    });

    // 多步用例在同一个工作区里顺序执行：后台命令的启动、占位冲突与结果回收
    // 只能靠前一步留下的状态证明，每一步单独建工作区就断掉了因果。
    for (const [stepIndex, step] of caseSteps(testCase).entries()) {
      contextCalls = 0;
      report = null;
      const call: ToolCallRequest = {
        tool: step.tool,
        toolCallId: `eval-${testCase.id}-${stepIndex}`,
        arguments: step.arguments,
        ...(step.payload === undefined ? {} : { payload: step.payload }),
      };
      const result = await dispatcher.dispatch(call);
      outcomes.push({
        id: testCase.id,
        stepIndex,
        toolCallId: call.toolCallId,
        result,
        report,
        contextCalls,
        content: renderContent(result),
        files: collectFiles(caseRoot, step.expect.files ?? {}),
      });
    }
  }
  return outcomes;
}

/** 按数据集声明的文件清单取最终内容；文件不存在记为 null。 */
function collectFiles(root: string, wanted: Record<string, string | null>): Record<string, string | null> {
  const actual: Record<string, string | null> = {};
  for (const name of Object.keys(wanted)) {
    const absolute = join(root, name);
    actual[name] = existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
  }
  return actual;
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) picked[key] = source[key];
  return picked;
}

/**
 * 只取数据集声明过的字段，避免把实现里额外的噪音（时间戳、绝对路径）带进断言，
 * 同时保证「期望里多写的字段」不会被忽略。
 */
export function expectableOutcome(
  outcome: DispatchOutcome,
  expect: DispatchExpectation,
): Record<string, unknown> {
  const issues = outcome.report?.issues ?? [];
  const picked: Record<string, unknown> = {};
  if ("status" in expect) picked.status = outcome.result.status;
  if ("code" in expect) {
    picked.code = outcome.result.status === "error" ? outcome.result.code : undefined;
  }
  if ("stage" in expect) picked.stage = outcome.report?.stage;
  if ("repairs" in expect) {
    picked.repairs = (outcome.result.repairs ?? []).map((repair) => ({
      key: repair.key,
      kind: repair.kind,
    }));
  }
  if ("issuePaths" in expect) picked.issuePaths = issues.map((issue) => issue.path);
  if ("issueExpected" in expect) picked.issueExpected = issues.map((issue) => issue.expected);
  if ("issueCount" in expect) picked.issueCount = issues.length;
  if ("exitCode" in expect) picked.exitCode = outcome.result.meta?.exitCode;
  if ("contextCalls" in expect) picked.contextCalls = outcome.contextCalls;
  if ("meta" in expect) {
    const wanted = Object.keys(expect.meta ?? {});
    picked.meta = pick(outcome.result.meta ?? {}, wanted);
  }
  if ("files" in expect) picked.files = outcome.files;
  return picked;
}

const CONTENT_ASSERTIONS = new Set(["contentIncludes", "contentExcludes", "contentOrder"]);

/** 期望里由「输出正文」而非「结构化字段」断言的键。 */
export function expectedOutcomeFields(expect: DispatchExpectation): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(expect)) {
    if (!CONTENT_ASSERTIONS.has(key)) fields[key] = value;
  }
  return fields;
}

export function matchesExpectation(outcome: DispatchOutcome, expect: DispatchExpectation): boolean {
  if (!isDeepStrictEqual(expectableOutcome(outcome, expect), expectedOutcomeFields(expect))) {
    return false;
  }
  const content = outcome.content;
  if (!(expect.contentIncludes ?? []).every((fragment) => content.includes(fragment))) return false;
  if ((expect.contentExcludes ?? []).some((fragment) => content.includes(fragment))) return false;
  for (const [first, second] of expect.contentOrder ?? []) {
    const firstIndex = content.indexOf(first);
    const secondIndex = content.indexOf(second);
    if (firstIndex < 0 || secondIndex < 0 || firstIndex >= secondIndex) return false;
  }
  return true;
}
