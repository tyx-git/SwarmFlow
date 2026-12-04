// 全项目统一的结果/错误模型。
//
// data 层用 ToolsResult 表达，失败作为值返回，调用方可以继续：
// - status："success" | "error"，表示这一步是否成功；
// - message：成功时承载返回值（工具结果是 { content, meta } 对象）；失败时是错误说明（string）；
// - code：失败时的错误类型，取自 DataCode（工具/上下文业务码，如 DataCode.ReadFileNotFound）；
// - cause：原始异常或附加数据，便于日志与调试。
//
// throw 层用 SystemError 表达，用于配置缺失、审批挂起等无法继续的情况：
// 继承 Error，只有 code/message/cause，没有 status；成功就继续，失败才抛。
// 两个枚举是错误类型的唯一来源：ToolsResult.code 取 DataCode，SystemError.code 取 SystemCode。

export type ToolsStatus = "success" | "error";

// 数据层业务错误码：工具执行失败、上下文/压缩失败。值即码名，日志与评测按字符串比较。
export enum DataCode {
  ReadFileIoError = "ReadFileIoError",
  ReadFileNotFound = "ReadFileNotFound",
  ReadFileNotAFile = "ReadFileNotAFile",
  ReadFileImageTooLarge = "ReadFileImageTooLarge",
  ReadFileImageNeedsMultimodal = "ReadFileImageNeedsMultimodal",
  ReadFileDocumentUnsupported = "ReadFileDocumentUnsupported",
  ReadFileTooLarge = "ReadFileTooLarge",
  ReadFileBinaryUnsupported = "ReadFileBinaryUnsupported",
  ReadFileWindowInvalid = "ReadFileWindowInvalid",
  EditPathInvalid = "EditPathInvalid",
  EditIoError = "EditIoError",
  EditNotAFile = "EditNotAFile",
  EditFileTooLarge = "EditFileTooLarge",
  EditBinaryFile = "EditBinaryFile",
  EditMissingPatch = "EditMissingPatch",
  EditParseError = "EditParseError",
  EditDuplicatePath = "EditDuplicatePath",
  EditMoveSamePath = "EditMoveSamePath",
  EditApplyFailed = "EditApplyFailed",
  BashNoShell = "BashNoShell",
  BashSpawnFailed = "BashSpawnFailed",
  SearchContextUnavailable = "SearchContextUnavailable",
  SearchContextFailed = "SearchContextFailed",
  JsoncParseError = "JsoncParseError",
  ContextBudgetInvalid = "ContextBudgetInvalid",
  ContextLogCorrupt = "ContextLogCorrupt",
  ContextProjectionInvalid = "ContextProjectionInvalid",
  ContextCheckpointMismatch = "ContextCheckpointMismatch",
  ContextSessionInvalid = "ContextSessionInvalid",
  ContextSessionMismatch = "ContextSessionMismatch",
  ContextLockHeld = "ContextLockHeld",
  CompactContinuationInvalid = "CompactContinuationInvalid",
  CompactNoReduction = "CompactNoReduction",
  CompactUnknown = "CompactUnknown",
  CompactWorkspaceLow = "CompactWorkspaceLow",
  CompactArchiveRequired = "CompactArchiveRequired",
}

// 系统级错误码：调度流水线在哪一关失败（SystemError.code 与 ToolDispatchError.reason）。
// CommandRejected/McpError/HookFailed 预留给尚未接入的命令分类器/MCP/hook。
export enum SystemCode {
  ToolUnknown = "ToolUnknown",
  ToolInvalidArguments = "ToolInvalidArguments",
  ToolRepairFailed = "ToolRepairFailed",
  ToolPermissionDenied = "ToolPermissionDenied",
  ToolExecutionFailed = "ToolExecutionFailed",
  ToolNonzeroExit = "ToolNonzeroExit",
  ToolCommandRejected = "ToolCommandRejected",
  ToolMcpError = "ToolMcpError",
  ToolHookFailed = "ToolHookFailed",
  ToolConfigError = "ToolConfigError",
  ToolDispatchInvariant = "ToolDispatchInvariant",
}

export class ToolsResult<T = unknown> {
  private constructor(
    readonly status: ToolsStatus,
    readonly message: T,
    readonly code?: DataCode,
    readonly cause?: unknown,
  ) {}

  static success<T>(message: T): ToolsResult<T> {
    return new ToolsResult("success", message);
  }

  static failure(message: string, code: DataCode, cause?: unknown): ToolsResult<string> {
    return new ToolsResult("error", message, code, cause);
  }

  get ok(): boolean {
    return this.status === "success";
  }
}

// 成功结果：message 即返回值。
export function ok<T>(message: T): ToolsResult<T> {
  return ToolsResult.success(message);
}

// 失败结果：message 是错误说明，code 是错误类型。
export function failure(message: string, code: DataCode, cause?: unknown): ToolsResult<string> {
  return ToolsResult.failure(message, code, cause);
}

// 兼容旧写法：appError(code, message, cause) 直接构造失败结果。
export function appError(code: DataCode, message: string, cause?: unknown): ToolsResult<string> {
  return failure(message, code, cause);
}

// 兼容旧写法：err(failure) 原样返回失败结果。
export function err(result: ToolsResult<string>): ToolsResult<string> {
  return result;
}

export function isToolsSuccess<T>(
  result: ToolsResult<T> | ToolsResult<string>,
): result is ToolsResult<T> {
  return result.status === "success";
}

export function isToolsFailure(
  result: ToolsResult<unknown> | ToolsResult<string>,
): result is ToolsResult<string> {
  return result.status === "error";
}

export class SystemError extends Error {
  readonly code: SystemCode;

  constructor(code: SystemCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SystemError";
    this.code = code;
  }
}
