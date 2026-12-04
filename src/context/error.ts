// context 子系统的错误构造器。失败值统一用 src/error/base.ts 的 ToolsResult。
import { appError, type DataCode, type ToolsResult } from "../error/base.js";

export function contextError(
  code: DataCode,
  message: string,
  cause?: unknown,
): ToolsResult<string> {
  return appError(code, message, cause);
}