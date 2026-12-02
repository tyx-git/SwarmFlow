// 全项目统一的结果/错误模型。
//
// data 层用 ToolsResult 表达，失败作为值返回，调用方可以继续：
// - status："success" | "error"，表示这一步是否成功；
// - message：成功时承载返回值（工具结果是 { content, meta } 对象）；失败时是错误说明（string）；
// - code：失败时的错误类型（工具/领域码，如 "TOOL_ARG_INVALID"、"PATCH_PARSE"、"FILE_VERSION_CONFLICT"）；
// - cause：原始异常或附加数据，便于日志与调试。
//
// throw 层用 SystemError 表达，用于配置缺失、审批挂起等无法继续的情况：
// 继承 Error，只有 code/message/cause，没有 status；成功就继续，失败才抛。

export type ToolsStatus = "success" | "error";

export class ToolsResult<T = unknown> {
  private constructor(
    readonly status: ToolsStatus,
    readonly message: T,
    readonly code?: string,
    readonly cause?: unknown,
  ) {}

  static success<T>(message: T): ToolsResult<T> {
    return new ToolsResult("success", message);
  }

  static failure(message: string, code: string, cause?: unknown): ToolsResult<string> {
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
export function failure(message: string, code: string, cause?: unknown): ToolsResult<string> {
  return ToolsResult.failure(message, code, cause);
}

// 兼容旧写法：appError(code, message, cause) 直接构造失败结果。
export function appError(code: string, message: string, cause?: unknown): ToolsResult<string> {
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
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SystemError";
    this.code = code;
  }
}
