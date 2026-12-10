// context 子系统的错误构造器。失败值统一用 src/error/base.ts 的 DataResult。
import { appError, type DataCode, type DataResult } from "../error/base.js";

export function contextError(
  code: DataCode,
  message: string,
  cause?: unknown,
): DataResult<string> {
  return appError(code, message, cause);
}