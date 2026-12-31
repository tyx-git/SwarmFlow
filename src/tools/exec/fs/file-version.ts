/** 文件版本快照与冲突校验：用修改时间和大小检测编辑期间的并发变更。 */

import { SystemError, ErrorCode } from "../../../lib/index.js";
import { existsSync, statSync } from "node:fs";

import { FILE_CONTENT_MAX_BYTES } from "../../../env.js";

export interface FileVersionSnapshot {
  exists: boolean;
  mtimeMs?: number;
  size?: number;
  ino?: number;
  dev?: number;
  mode?: number;
}

/** `FileVersionConflict` 的 `details`：文件路径与期望/实际的版本快照。 */
export type FileVersionConflictDetails = {
  path: string;
  expectedVersion: FileVersionSnapshot;
  actualVersion: FileVersionSnapshot;
};

/** 构造一次"编辑期间文件被改动"的冲突错误。 */
export function fileVersionConflictError(
  message: string,
  details: FileVersionConflictDetails,
): SystemError {
  return new SystemError(message, {
    code: ErrorCode.FileVersionConflict,
    details,
  });
}

/** 判断是否为"编辑期间文件被改动"的冲突错误。 */
export function isFileVersionConflictError(
  err: unknown,
): err is SystemError & { details: FileVersionConflictDetails } {
  return err instanceof SystemError && err.code === ErrorCode.FileVersionConflict;
}

export function getFileVersionSnapshot(filePath: string): FileVersionSnapshot {
  if (!existsSync(filePath)) return { exists: false };
  const st = statSync(filePath);
  return {
    exists: true,
    mtimeMs: Math.trunc(st.mtimeMs),
    size: st.size,
    ino: typeof st.ino === "number" ? st.ino : undefined,
    dev: typeof st.dev === "number" ? st.dev : undefined,
    mode: st.mode,
  };
}

export function fileTooLargeMessage(sizeBytes: number): string {
  const sizeMB = (sizeBytes / 1024 / 1024).toFixed(1);
  return `File too large (${sizeMB} MB, limit ${FILE_CONTENT_MAX_BYTES / 1024 / 1024} MB).`;
}

/** patch-edit 在整文件读取前使用同一 50MB 上限。 */
export function existingFileTooLarge(snapshot: FileVersionSnapshot): string | null {
  if (snapshot.exists && snapshot.size !== undefined && snapshot.size > FILE_CONTENT_MAX_BYTES) {
    return fileTooLargeMessage(snapshot.size);
  }
  return null;
}

export function sameFileVersion(a: FileVersionSnapshot, b: FileVersionSnapshot): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists && !b.exists) return true;
  return (
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}
