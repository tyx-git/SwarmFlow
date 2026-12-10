// 全项目统一的结果/错误模型。
//
// data 层用 ToolsResult 表达，失败作为值返回，调用方可以继续：
// - status："success" | "error"，表示这一步是否成功；
// - message：载荷。成功时是返回值；失败时一般是错误说明（string），
//   需要同时交出可见输出时可以是 ToolResult 这类结构（此时由工具自己渲染 Error: 文本）；
// - code：失败时的错误类型，取自 DataCode；
// - cause：原始异常或附加数据，便于日志与调试。
//
// throw 层用 SystemError 表达，用于配置缺失、重复注册等无法继续的情况：
// 继承 Error，只有 code/message/cause，没有 status；成功就继续，失败才抛。
//
// 两个枚举按交付方式二分，每种交付方式只有一处定义，一个错误只有一个码：
// - 作为值返回的失败 → DataCode（工具执行失败、参数非法、权限拒绝、上下文/压缩失败）；
// - throw 层 → SystemCode（只剩配置错误与调度器不变量）。

export type ToolsStatus = "success" | "error";

// 数据层业务错误码：以值返回的失败。值即码名，日志与评测按字符串比较。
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
  BashNonzeroExit = "BashNonzeroExit",
  BashKilled = "BashKilled",
  BashTimedOut = "BashTimedOut",
  BashShellBusy = "BashShellBusy",
  AwaitTargetNotFound = "AwaitTargetNotFound",
  SearchContextUnavailable = "SearchContextUnavailable",
  SearchContextFailed = "SearchContextFailed",
  // 调度入口的失败：工具名未知、参数非法、修复失败、权限不足。
  // 它们作为结果返回而不是抛出，因此属于 data 层。
  ToolUnknown = "ToolUnknown",
  ToolInvalidArguments = "ToolInvalidArguments",
  ToolRepairFailed = "ToolRepairFailed",
  ToolPermissionDenied = "ToolPermissionDenied",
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

// throw 层错误码：只覆盖无法降级成「值」的情况——配置错误与调度器不变量被破坏。
export enum SystemCode {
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

  static failure<T>(message: T, code: DataCode, cause?: unknown): ToolsResult<T> {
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

// 失败结果：payload 是错误说明（string），或者工具用来承载输出的结构（如 ToolResult）。
export function failure<T>(payload: T, code: DataCode, cause?: unknown): ToolsResult<T> {
  return ToolsResult.failure(payload, code, cause);
}

// 兼容旧写法：appError(code, message, cause) 直接构造 string 载荷的失败结果。
export function appError(code: DataCode, message: string, cause?: unknown): ToolsResult<string> {
  return failure(message, code, cause);
}

// 兼容旧写法：err(failure) 原样返回失败结果。
export function err<T>(result: ToolsResult<T>): ToolsResult<T> {
  return result;
}

export function isToolsSuccess<T>(
  result: ToolsResult<T> | ToolsResult<string>,
): result is ToolsResult<T> {
  return result.status === "success";
}

// 失败判定是纯布尔量：载荷可能是 string，也可能是工具自己渲染好的结构，
// 需要区分的调用方按 typeof result.message === "string" 自行收窄。
export function isToolsFailure(result: ToolsResult<unknown>): boolean {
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