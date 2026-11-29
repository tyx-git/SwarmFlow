// 工具路径解析：把模型给的路径统一到工作区根与系统原生分隔符。
// 纯路径运算（不碰文件系统、无模块级状态），可并发调用。

import { isAbsolute, relative, resolve, sep } from "node:path";

// 分隔符归一：'/' 与 '\' 都换成当前系统的原生分隔符（Windows: \，POSIX: /）。
// 连续的重复分隔符由 path.resolve / path.relative 自行折叠；UNC 前导 `\\`
// 在 Windows 上按字符替换后保持不变。
export function normalizeSeparators(pathLike: string): string {
  return pathLike.replace(/[\\/]/g, sep);
}

// 工具输入路径解析：绝对路径原样使用；相对路径固定相对工作区根。
export function resolveToolPath(rawPath: string, workspaceRoot: string): string {
  const root = resolve(normalizeSeparators(workspaceRoot));
  const normalized = normalizeSeparators(rawPath);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(root, normalized);
}

// 模型可见路径：工作区内是相对路径（原生分隔符），区外回退为绝对路径。
// 相对路径逃逸出工作区时同样回退为绝对路径，避免 `..\other\x` 这类易误读的显示。
export function toDisplayPath(absolutePath: string, workspaceRoot: string): string {
  const root = resolve(normalizeSeparators(workspaceRoot));
  const target = resolve(normalizeSeparators(absolutePath));
  const rel = relative(root, target);
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return target;
  return rel;
}
