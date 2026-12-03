// context 子系统的错误码与构造器。失败值统一用 src/error/base.ts 的 ToolsResult。
import { appError, type ToolsResult } from "../error/base.js";

export type ContextErrorCode =
  | "E_CONTEXT_BUDGET_INVALID"
  | "E_CONTEXT_LOG_CORRUPT"
  | "E_CONTEXT_PROJECTION_INVALID"
  | "E_CONTEXT_CHECKPOINT_MISMATCH"
  | "E_CONTEXT_SESSION_INVALID"
  | "E_CONTEXT_SESSION_MISMATCH"
  | "E_CONTEXT_LOCK_HELD"
  | "E_COMPACT_CONTINUATION_INVALID"
  | "E_COMPACT_NO_REDUCTION"
  | "E_COMPACT_UNKNOWN"
  | "E_COMPACT_WORKSPACE_LOW"
  | "E_COMPACT_ARCHIVE_REQUIRED";

export function contextError(
  code: ContextErrorCode,
  message: string,
  cause?: unknown,
): ToolsResult<string> {
  return appError(code, message, cause);
}
