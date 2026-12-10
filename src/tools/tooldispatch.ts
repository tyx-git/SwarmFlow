// 工具调度器：把模型发来的工具调用变成一次受控执行。
// 流程：查找定义 → 解析参数 → schema 校验 → repair.ts 纯函数修复 → 重校验
//       → 权限闸门 → 执行器 → 统一 JSON 结果。
// 错误分层：工具执行失败等以 JSON（data 层）返回，调用方可以继续；
// 配置缺失/重复注册等直接 throw（throw 层），由上层中断本轮。

import { PERMISSION_MODE_ORDER, type PermissionMode } from "../env.js";
import {
  DataCode,
  SystemCode,
  SystemError,
  isToolsSuccess,
} from "../error/base.js";
import {
  repairAutolinkPath,
  repairToStringArray,
  type ArgRepairKind,
} from "./repair.js";
import { TOOL_DEFINITIONS } from "./regtools.js";
import type {
  ToolContentBlock,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from "./share/types.js";

export interface ToolCallRequest {
  tool: string;
  toolCallId: string;
  // JSON 字符串或已解析对象；解析失败算 parse 阶段的非法调用。
  arguments: unknown;
  // 零参数工具（apply_patch）的外部输入，注入 ctx.patchText。
  payload?: string;
}

export interface ToolValidationIssue {
  path: string;
  expected: string;
  received: string;
  message: string;
}

export interface ToolRepairRecord {
  key: string;
  kind: ArgRepairKind;
}

// 一次调用的公共字段：成功与失败共用一份载荷，判定只靠 status。
export interface ToolDispatchCommon {
  tool: string;
  toolCallId: string;
  content: ToolContentBlock[];
  meta?: Record<string, unknown>;
  repairs?: ToolRepairRecord[];
}

// 失败时 code 是唯一原因码（取自 DataCode）：工具自己的失败透传自己的码，
// 调度入口的失败（未知工具/参数/修复/权限）用 DataCode.Tool* 这几个。
export type ToolDispatchResult =
  | (ToolDispatchCommon & { status: "success" })
  | (ToolDispatchCommon & { status: "error"; code: DataCode });

// 无法自行修复的请求：交给上层调度器（比如提示模型重发或终止本轮）。
export interface InvalidToolCallReport {
  toolCallId: string;
  tool: string;
  rawArguments: unknown;
  stage: "parse" | "repair" | "validate";
  issues: ToolValidationIssue[];
  repairs: ToolRepairRecord[];
}

export interface ToolDispatcherOptions {
  // 缺省使用 regtools.ts 的 TOOL_DEFINITIONS。
  definitions?: readonly ToolDefinition<unknown>[];
  permissionMode: PermissionMode;
  // 每次调用取最新的上下文；缺失/抛错属于 throw 层。
  getContext: () => ToolContext;
  onInvalidToolCall?: (report: InvalidToolCallReport) => void;
}

export interface ToolDispatcher {
  dispatch(call: ToolCallRequest): Promise<ToolDispatchResult>;
}

// throw 层配置错误：重复注册、上下文缺失等，不能降级成工具结果。
export class ToolConfigError extends SystemError {
  constructor(message: string) {
    super(SystemCode.ToolConfigError, message);
    this.name = "ToolConfigError";
  }
}

const PATH_KEYS = new Set(["path", "file", "cwd", "target", "directory"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function displayPath(path: string): string {
  return path.length === 0 ? "(root)" : path;
}

function joinPath(parent: string, key: string): string {
  return parent.length === 0 ? key : `${parent}.${key}`;
}

function pushIssue(
  issues: ToolValidationIssue[],
  path: string,
  expected: string,
  value: unknown,
  message?: string,
): void {
  const name = displayPath(path);
  const received = describeValue(value);
  issues.push({
    path: name,
    expected,
    received,
    message: message ?? `${name}: expected ${expected}, received ${received}.`,
  });
}

// 数值范围与 enum 与声明的类型正交：必须在类型校验之后统一执行，否则
// `{type:"integer", minimum:1}` 这类 schema 的约束永远不会被检查。
function validateConstraints(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  issues: ToolValidationIssue[],
): void {
  if (typeof value === "number") {
    const minimum = schema["minimum"];
    if (typeof minimum === "number" && value < minimum) {
      pushIssue(issues, path, `>= ${minimum}`, value);
    }
    const maximum = schema["maximum"];
    if (typeof maximum === "number" && value > maximum) {
      pushIssue(issues, path, `<= ${maximum}`, value);
    }
  }

  if (typeof value === "string") {
    const minLength = schema["minLength"];
    if (typeof minLength === "number" && value.length < minLength) {
      pushIssue(issues, path, `at least ${minLength} character(s)`, value);
    }
    const pattern = schema["pattern"];
    if (typeof pattern === "string") {
      if (!new RegExp(pattern, "u").test(value)) {
        pushIssue(issues, path, `match /${pattern}/`, value);
      }
    }
  }

  const enumValues = schema["enum"];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    if (!enumValues.some((candidate) => candidate === value)) {
      pushIssue(issues, path, `one of ${JSON.stringify(enumValues)}`, value);
    }
  }
}

function validateValue(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  issues: ToolValidationIssue[],
): void {
  const type = schema["type"];

  if (type === "object") {
    if (!isPlainObject(value)) {
      pushIssue(issues, path, "object", value);
      return;
    }
    const required = Array.isArray(schema["required"]) ? schema["required"] : [];
    for (const key of required) {
      if (typeof key !== "string") continue;
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        pushIssue(
          issues,
          joinPath(path, key),
          "(required)",
          undefined,
          `Missing required argument '${joinPath(path, key)}'.`,
        );
      }
    }
    const properties = isPlainObject(schema["properties"]) ? schema["properties"] : {};
    for (const [key, childSchema] of Object.entries(properties)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (!isPlainObject(childSchema)) continue;
      validateValue(childSchema, value[key], joinPath(path, key), issues);
    }
    if (schema["additionalProperties"] === false) {
      for (const key of Object.keys(value)) {
        if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
        pushIssue(
          issues,
          joinPath(path, key),
          "(not allowed)",
          value[key],
          `Unexpected argument '${joinPath(path, key)}'.`,
        );
      }
    }
    return;
  }

  if (type === "array") {
    if (!Array.isArray(value)) {
      pushIssue(issues, path, "array", value);
      return;
    }
    const items = schema["items"];
    if (isPlainObject(items)) {
      value.forEach((item, index) => {
        validateValue(items, item, `${displayPath(path)}[${index}]`, issues);
      });
    }
    return;
  }

  if (type === "string") {
    if (typeof value !== "string") pushIssue(issues, path, "string", value);
  } else if (type === "integer") {
    if (!(typeof value === "number" && Number.isInteger(value))) {
      pushIssue(issues, path, "integer", value);
    }
  } else if (type === "number") {
    if (!(typeof value === "number" && Number.isFinite(value))) {
      pushIssue(issues, path, "number", value);
    }
  } else if (type === "boolean") {
    if (typeof value !== "boolean") pushIssue(issues, path, "boolean", value);
  }

  validateConstraints(schema, value, path, issues);
}

function validateArguments(
  schema: Record<string, unknown>,
  value: unknown,
): ToolValidationIssue[] {
  const issues: ToolValidationIssue[] = [];
  validateValue(schema, value, "", issues);
  return issues;
}

// 纯词法归一（autolink 路径、字符串化数组）：不依赖 schema 先失败，修复后由调用方重新校验。
function repairArguments(
  definition: ToolDefinition<unknown>,
  args: Record<string, unknown>,
  repairs: ToolRepairRecord[],
): Record<string, unknown> {
  const properties = isPlainObject(definition.inputSchema["properties"])
    ? definition.inputSchema["properties"]
    : {};
  let repaired: Record<string, unknown> = args;

  for (const [key, childSchema] of Object.entries(properties)) {
    if (!isPlainObject(childSchema)) continue;
    const value = repaired[key];
    if (value === undefined) continue;
    const type = childSchema["type"];

    if (type === "array") {
      const items = isPlainObject(childSchema["items"]) ? childSchema["items"] : undefined;
      if (items !== undefined && items["type"] === "string") {
        const outcome = repairToStringArray(value);
        if (outcome !== null) {
          repaired = { ...repaired, [key]: outcome.value };
          repairs.push({ key, kind: outcome.kind });
        }
      }
      continue;
    }

    if (type === "string" && PATH_KEYS.has(key) && typeof value === "string") {
      const outcome = repairAutolinkPath(value);
      if (outcome.repaired) {
        repaired = { ...repaired, [key]: outcome.value };
        repairs.push({ key, kind: "autolink_path_unwrap" });
      }
    }
  }

  return repaired;
}

function textContent(text: string): ToolContentBlock[] {
  return [{ type: "text", text }];
}

function successResult(
  call: ToolCallRequest,
  content: ToolContentBlock[],
  meta: Record<string, unknown> | undefined,
  repairs: readonly ToolRepairRecord[],
): ToolDispatchResult {
  return {
    status: "success",
    tool: call.tool,
    toolCallId: call.toolCallId,
    content,
    ...(meta !== undefined ? { meta } : {}),
    ...(repairs.length > 0 ? { repairs: [...repairs] } : {}),
  };
}

function errorResult(
  call: ToolCallRequest,
  content: ToolContentBlock[],
  code: DataCode,
  repairs: readonly ToolRepairRecord[],
  meta?: Record<string, unknown>,
): ToolDispatchResult {
  return {
    status: "error",
    code,
    tool: call.tool,
    toolCallId: call.toolCallId,
    content,
    ...(meta !== undefined ? { meta } : {}),
    ...(repairs.length > 0 ? { repairs: [...repairs] } : {}),
  };
}

function reportInvalid(
  options: ToolDispatcherOptions,
  report: InvalidToolCallReport,
): void {
  try {
    options.onInvalidToolCall?.(report);
  } catch {
    // 上报失败不能影响调度结果。
  }
}

export function createToolDispatcher(options: ToolDispatcherOptions): ToolDispatcher {
  // 各工具入参已经在 dispatch 里按 schema 校验，收窄成 unknown 只为统一入口类型。
  const definitions =
    options.definitions ?? (TOOL_DEFINITIONS as readonly ToolDefinition<unknown>[]);
  const registry = new Map<string, ToolDefinition<unknown>>();
  for (const definition of definitions) {
    if (registry.has(definition.name)) {
      throw new ToolConfigError(`Duplicate tool registration for '${definition.name}'.`);
    }
    registry.set(definition.name, definition);
  }

  return {
    async dispatch(call: ToolCallRequest): Promise<ToolDispatchResult> {
      const definition = registry.get(call.tool);
      if (definition === undefined) {
        return errorResult(
          call,
          textContent(`Error: Unknown tool '${call.tool}'.`),
          DataCode.ToolUnknown,
          [],
        );
      }

      const context = options.getContext();

      let args: unknown;
      if (typeof call.arguments === "string") {
        try {
          args = JSON.parse(call.arguments) as unknown;
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          reportInvalid(options, {
            toolCallId: call.toolCallId,
            tool: call.tool,
            rawArguments: call.arguments,
            stage: "parse",
            issues: [],
            repairs: [],
          });
          return errorResult(
            call,
            textContent(`Error: Invalid JSON arguments for '${call.tool}': ${message}`),
            DataCode.ToolInvalidArguments,
            [],
          );
        }
      } else {
        args = call.arguments;
      }

      if (!isPlainObject(args)) {
        const issue: ToolValidationIssue = {
          path: "(root)",
          expected: "object",
          received: describeValue(args),
          message: "arguments must be a JSON object.",
        };
        reportInvalid(options, {
          toolCallId: call.toolCallId,
          tool: call.tool,
          rawArguments: call.arguments,
          stage: "validate",
          issues: [issue],
          repairs: [],
        });
        return errorResult(
          call,
          textContent(`Error: Invalid arguments for '${call.tool}': ${issue.message}`),
          DataCode.ToolInvalidArguments,
          [],
        );
      }

      const firstIssues = validateArguments(definition.inputSchema, args);
      let effectiveArgs = args;
      let repairs: ToolRepairRecord[] = [];

      // 修复是纯词法归一（autolink/字符串化数组），不依赖 schema 先失败；
      // 修复后必须重新校验，避免把无效值放行给执行器。
      repairs = [];
      effectiveArgs = repairArguments(definition, args, repairs);

      if (firstIssues.length > 0 || repairs.length > 0) {
        const secondIssues = validateArguments(definition.inputSchema, effectiveArgs);

        if (secondIssues.length > 0) {
          const code =
            repairs.length > 0
              ? DataCode.ToolRepairFailed
              : DataCode.ToolInvalidArguments;
          const firstIssue = secondIssues[0];
          reportInvalid(options, {
            toolCallId: call.toolCallId,
            tool: call.tool,
            rawArguments: call.arguments,
            stage: repairs.length > 0 ? "repair" : "validate",
            issues: secondIssues,
            repairs,
          });
          return errorResult(
            call,
            textContent(`Error: Invalid arguments for '${call.tool}': ${firstIssue.message}`),
            code,
            repairs,
          );
        }
      }

      const sessionOrder = PERMISSION_MODE_ORDER[options.permissionMode];
      const requiredOrder = PERMISSION_MODE_ORDER[definition.permission];
      if (requiredOrder > sessionOrder) {
        const message =
          `Tool '${call.tool}' requires permission '${definition.permission}' but the session ` +
          `is in '${options.permissionMode}' mode.`;
        return errorResult(
          call,
          textContent(`Error: ${message}`),
          DataCode.ToolPermissionDenied,
          repairs,
        );
      }

      const toolContext: ToolContext = { ...context };
      if (call.payload !== undefined) toolContext.patchText = call.payload;

      const outcome = await definition.execute(effectiveArgs, toolContext);

      // 失败有两种载荷：纯文本（由调度器统一渲染 "Error: ..."）或工具自己渲染好的
      // 结果（正文与 meta 原样搬运，例如 bash 的非零退出）。先按状态分流，避免
      // 先做泛型收窄把另一种载荷从并集里删掉。
      if (outcome.status === "error") {
        const code = outcome.code;
        if (code === undefined) {
          throw new SystemError(
            SystemCode.ToolDispatchInvariant,
            "Tool returned a failure without a code.",
          );
        }
        const payload = outcome.message;
        return typeof payload === "string"
          ? errorResult(call, textContent(`Error: ${payload}`), code, repairs)
          : errorResult(call, payload.content, code, repairs, payload.meta);
      }

      if (!isToolsSuccess<ToolResult>(outcome)) {
        throw new SystemError(
          SystemCode.ToolDispatchInvariant,
          "Tool returned a success without a result payload.",
        );
      }
      return successResult(call, outcome.message.content, outcome.message.meta, repairs);
    },
  };
}
