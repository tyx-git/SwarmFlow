// Codex 风格补丁工具：模型调用 apply_patch 时零参数，补丁正文由运行时抽取到 ctx.patchText。
// 解析与应用交给 share/patches 引擎；本文件只负责路径解析、预检、IO 与结果文本。

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { FILE_CONTENT_MAX_BYTES } from "../env.js";
import { appError, err, ok, type ToolsResult } from "../error/base.js";
import type { ToolContext, ToolOutcome, ToolResult } from "./share/types.js";
import { resolveToolPath, toDisplayPath } from "./share/scoping.js";
import {
  ApplyPatchFailure,
  applyHunks,
  formatParseError,
  parsePatch,
  ParseError,
  type AffectedChange,
  type Hunk,
  type PatchIo,
} from "./share/patches/index.js";

// 只嗅探开头 4 KB 判断二进制，避免把 50 MB 文件整块读进内存。
const BINARY_SNIFF_BYTES = 4096;

export type ApplyPatchInput = Record<string, never>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statOrNull(filePath: string): Stats | null {
  try {
    return statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function hasBinaryContent(filePath: string): boolean {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(BINARY_SNIFF_BYTES);
    const bytesRead = readSync(fd, buffer, 0, BINARY_SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    closeSync(fd);
  }
}

// 预检：存在性、是否目录、50 MB 上限与二进制嗅探。required=false 时允许文件不存在。
function inspectFile(filePath: string, displayPath: string, required: boolean): ToolsResult<string> | null {
  let stats: Stats;
  try {
    const found = statOrNull(filePath);
    if (found === null) {
      return required
        ? appError("EDIT_PATH_INVALID", `File not found: ${displayPath}`)
        : null;
    }
    stats = found;
  } catch (error) {
    return appError("EDIT_IO_ERROR", `Failed to inspect ${displayPath}: ${errorMessage(error)}`);
  }

  if (stats.isDirectory()) {
    return appError("EDIT_NOT_A_FILE", `Not a file: ${displayPath}`);
  }
  if (stats.size > FILE_CONTENT_MAX_BYTES) {
    return appError(
      "EDIT_FILE_TOO_LARGE",
      `${displayPath} is larger than 50 MB; refusing to edit.`,
    );
  }
  if (hasBinaryContent(filePath)) {
    return appError("EDIT_BINARY_FILE", `${displayPath} looks like a binary file; refusing to edit.`);
  }
  return null;
}

// 同目录 temp + rename：单文件替换是原子的，失败时原文件不动。Windows 上
// libuv 的 rename 使用 MOVEFILE_REPLACE_EXISTING，可覆盖已存在文件。
function atomicWriteTextFile(filePath: string, content: string): void {
  const directory = dirname(filePath);
  const tempPath = join(directory, `.${basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  let mode: number | undefined;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch {
    // 目标不存在：使用默认权限。
  }

  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(tempPath, content, { encoding: "utf8" });
    if (mode !== undefined) chmodSync(tempPath, mode);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // 清理失败时不要掩盖原始错误。
    }
    throw error;
  }
}

function createPatchIo(): PatchIo {
  return {
    async readText(filePath: string): Promise<string | null> {
      try {
        return readFileSync(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async writeText(filePath: string, content: string): Promise<void> {
      atomicWriteTextFile(filePath, content);
    },
    async remove(filePath: string): Promise<void> {
      unlinkSync(filePath);
    },
    async isDirectory(filePath: string): Promise<boolean> {
      try {
        return statSync(filePath).isDirectory();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    },
  };
}

function changeLabel(change: AffectedChange): string {
  return change.kind === "add" ? "A" : change.kind === "delete" ? "D" : "M";
}

function formatChanges(
  changes: readonly AffectedChange[],
  displayOf: (absolutePath: string) => string,
): string[] {
  return changes.map((change) => `${changeLabel(change)} ${displayOf(change.path)}`);
}

export async function executeApplyPatch(
  input: ApplyPatchInput,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  if (Object.keys(input).length > 0) {
    return err(
      appError(
        "EDIT_INVALID_ARGUMENT",
        "apply_patch takes no JSON arguments. Put the raw patch in the message body between " +
          "'*** Begin Patch' and '*** End Patch'.",
      ),
    );
  }

  const patchText = ctx.patchText;
  if (typeof patchText !== "string" || patchText.trim() === "") {
    return err(
      appError(
        "EDIT_MISSING_PATCH",
        "No patch found. Put the raw patch in the message body between '*** Begin Patch' and '*** End Patch'.",
      ),
    );
  }

  let hunks: Hunk[];
  try {
    hunks = parsePatch(patchText);
  } catch (error) {
    const message = error instanceof ParseError
      ? formatParseError(error)
      : errorMessage(error);
    return err(appError("EDIT_PARSE_ERROR", message));
  }

  const displayOf = (absolutePath: string): string =>
    toDisplayPath(absolutePath, ctx.workspaceRoot);
  const pathKey = (absolutePath: string): string =>
    process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;

  // 解析路径并做解析后去重：词法上的 `a/../a` 也必须命中同一个文件。
  const seen = new Set<string>();
  const resolved: Hunk[] = [];
  for (const hunk of hunks) {
    const path = resolveToolPath(hunk.path, ctx.workspaceRoot);
    const key = pathKey(path);
    if (seen.has(key)) {
      return err(
        appError(
          "EDIT_DUPLICATE_PATH",
          `Invalid patch: multiple operations target ${displayOf(path)}`,
        ),
      );
    }
    seen.add(key);

    if (hunk.kind === "update" && hunk.movePath !== null) {
      const destination = resolveToolPath(hunk.movePath, ctx.workspaceRoot);
      const destinationKey = pathKey(destination);
      if (destinationKey === key) {
        return err(
          appError(
            "EDIT_MOVE_SAME_PATH",
            `Move destination is the same as the source: ${displayOf(path)}`,
          ),
        );
      }
      if (seen.has(destinationKey)) {
        return err(
          appError(
            "EDIT_DUPLICATE_PATH",
            `Invalid patch: multiple operations target ${displayOf(destination)}`,
          ),
        );
      }
      seen.add(destinationKey);
      resolved.push({ ...hunk, path, movePath: destination });
    } else {
      resolved.push({ ...hunk, path });
    }
  }

  // 预检全部在写入之前完成：解析失败或预检失败时零写入。
  for (const hunk of resolved) {
    if (hunk.kind === "add") {
      const invalid = inspectFile(hunk.path, displayOf(hunk.path), false);
      if (invalid) return err(invalid);
      continue;
    }
    const invalid = inspectFile(hunk.path, displayOf(hunk.path), true);
    if (invalid) return err(invalid);
    if (hunk.kind === "update" && hunk.movePath !== null) {
      const destinationInvalid = inspectFile(hunk.movePath, displayOf(hunk.movePath), false);
      if (destinationInvalid) return err(destinationInvalid);
    }
  }

  try {
    const { changes } = await applyHunks(resolved, createPatchIo());
    const lines = formatChanges(changes, displayOf);
    const text = `Success. Updated the following files:\n${lines.join("\n")}`;
    return ok<ToolResult>({
      content: [{ type: "text", text }],
      meta: {
        changedPaths: changes.map((change) => displayOf(change.path)),
        patchFiles: changes.map((change) => ({
          kind: changeLabel(change),
          path: displayOf(change.path),
          ...(change.kind === "update" && change.from !== undefined
            ? { from: displayOf(change.from) }
            : {}),
        })),
      },
    });
  } catch (error) {
    if (error instanceof ApplyPatchFailure) {
      const applied = error.changes.length > 0
        ? `\nApplied before the failure:\n${formatChanges(error.changes, displayOf).join("\n")}`
        : "";
      return err(appError("EDIT_APPLY_FAILED", `${error.message}${applied}`));
    }
    return err(appError("EDIT_IO_ERROR", errorMessage(error)));
  }
}


