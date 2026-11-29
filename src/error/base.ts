// 全项目统一的错误值：错误作为数据返回，不抛异常。 
export interface AppError {
  // 稳定、机器可读的错误码，如 "JSONC_PARSE_ERROR"。 
  code: string;
  // 面向用户与日志的说明，含可定位信息。 
  message: string;
  // 原始异常或附加数据，便于调试。 
  cause?: unknown;
}

export function appError(code: string, message: string, cause?: unknown): AppError {
  return cause === undefined ? { code, message } : { code, message, cause };
}

// Result<T, E>：要么成功带值，要么失败带错误。 
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}