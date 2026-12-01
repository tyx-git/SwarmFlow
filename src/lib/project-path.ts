import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";

/**
 * 生成项目路径的 slug 格式：<name>_<sha256前6位>。
 *
 * 先解析成绝对路径，避免 `.`、`a/..`、末尾分隔符等写法产生不同的项目目录。
 * Windows 上不同大小写盘符仍会产生不同 slug；保持既有行为，改动会让
 * 已有会话失联，故不做大小写折叠。
 */
export function projectSlug(projectPath: string): string {
  const absolute = resolve(projectPath);
  const name = basename(absolute) || "root";
  const h = createHash("sha256").update(absolute).digest("hex").slice(0, 6);
  return `${name}_${h}`;
}
