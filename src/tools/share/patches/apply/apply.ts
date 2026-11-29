// Codex apply_patch 的顺序应用层（上游 lib.rs 的 apply_hunks_to_files）。
// 文件系统由工具层通过 PatchIo 注入；跨文件不原子：已写完的 hunk 保留，
// 失败时 ApplyPatchFailure.changes 记录这些变更。

import type { Hunk } from "../parse/types.js";
import { deriveNewContentsFromChunks } from "./update.js";

export interface PatchIo {
  // 读取文本；文件不存在返回 null。
  readText(path: string): Promise<string | null>;
  // 写入文本；实现方负责创建缺失的父目录，并保证单文件写入的原子性。
  writeText(path: string, content: string): Promise<void>;
  // 删除单个文件；目录必须报错。
  remove(path: string): Promise<void>;
  isDirectory(path: string): Promise<boolean>;
}

export interface AffectedPaths {
  added: string[];
  modified: string[];
  deleted: string[];
}

export type AffectedChange =
  | { kind: "add"; path: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; from?: string };

export class ApplyPatchFailure extends Error {
  readonly changes: readonly AffectedChange[];

  constructor(message: string, changes: readonly AffectedChange[]) {
    super(message);
    this.name = "ApplyPatchFailure";
    this.changes = changes;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 按 hunk 顺序应用补丁。hunk 里的路径必须已由工具层解析成绝对路径；
 * 失败抛出 ApplyPatchFailure，其 changes 只包含已经提交的变更。
 */
export async function applyHunks(
  hunks: readonly Hunk[],
  io: PatchIo,
): Promise<{ affected: AffectedPaths; changes: AffectedChange[] }> {
  const affected: AffectedPaths = { added: [], modified: [], deleted: [] };
  const changes: AffectedChange[] = [];

  if (hunks.length === 0) {
    throw new ApplyPatchFailure("No files were modified.", changes);
  }

  const fail = (message: string): ApplyPatchFailure => new ApplyPatchFailure(message, changes);

  for (const hunk of hunks) {
    const path = hunk.path;

    if (hunk.kind === "add") {
      try {
        await io.writeText(path, hunk.contents);
      } catch (error) {
        throw fail(`Failed to write file ${path}: ${errorText(error)}`);
      }
      changes.push({ kind: "add", path });
      affected.added.push(path);
      continue;
    }

    if (hunk.kind === "delete") {
      let isDirectory = false;
      try {
        isDirectory = await io.isDirectory(path);
      } catch (error) {
        throw fail(`Failed to delete file ${path}: ${errorText(error)}`);
      }
      if (isDirectory) {
        throw fail(`Failed to delete file ${path}: path is a directory`);
      }
      try {
        await io.remove(path);
      } catch (error) {
        throw fail(`Failed to delete file ${path}: ${errorText(error)}`);
      }
      changes.push({ kind: "delete", path });
      affected.deleted.push(path);
      continue;
    }

    let originalContents: string;
    try {
      const text = await io.readText(path);
      if (text === null) {
        throw fail(`Failed to read file to update ${path}`);
      }
      originalContents = text;
    } catch (error) {
      if (error instanceof ApplyPatchFailure) throw error;
      throw fail(`Failed to read file to update ${path}: ${errorText(error)}`);
    }

    let newContents: string;
    try {
      newContents = deriveNewContentsFromChunks(originalContents, path, hunk.chunks).newContents;
    } catch (error) {
      throw fail(errorText(error));
    }

    if (hunk.movePath !== null) {
      const destination = hunk.movePath;
      try {
        await io.writeText(destination, newContents);
      } catch (error) {
        throw fail(`Failed to write file ${destination}: ${errorText(error)}`);
      }
      changes.push({ kind: "add", path: destination });

      let isDirectory = false;
      try {
        isDirectory = await io.isDirectory(path);
      } catch (error) {
        throw fail(`Failed to remove original ${path}: ${errorText(error)}`);
      }
      if (isDirectory) {
        throw fail(`Failed to remove original ${path}: path is a directory`);
      }
      try {
        await io.remove(path);
      } catch (error) {
        throw fail(`Failed to remove original ${path}: ${errorText(error)}`);
      }

      // 源文件删除成功后才算一次 update（失败时目标保留并报 add）。
      changes[changes.length - 1] = { kind: "update", path: destination, from: path };
      affected.modified.push(destination);
      continue;
    }

    try {
      await io.writeText(path, newContents);
    } catch (error) {
      throw fail(`Failed to write file ${path}: ${errorText(error)}`);
    }
    changes.push({ kind: "update", path });
    affected.modified.push(path);
  }

  return { affected, changes };
}
