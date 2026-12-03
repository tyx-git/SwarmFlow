// 评测数据集的读取入口：统一解析 evaluation/ 下的 JSON 与 JSONL，并对格式错误给出
// 带文件与行号的错误，避免数据集写错时表现为莫名其妙的断言失败。
// 读取是同步的：数据集很小，测试在收集阶段就要用它生成用例。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EVALUATION_ROOT = fileURLToPath(new URL("../../../evaluation/", import.meta.url));

export class EvalDatasetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalDatasetError";
  }
}

export function evaluationPath(...segments: string[]): string {
  return path.join(EVALUATION_ROOT, ...segments);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function readJsonFile<T>(relativePath: string): T {
  const text = readFileSync(evaluationPath(relativePath), "utf8");
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new EvalDatasetError(`Invalid JSON in evaluation/${relativePath}: ${errorMessage(cause)}`);
  }
}

export function readJsonLines<T extends { id: string }>(relativePath: string): T[] {
  const text = readFileSync(evaluationPath(relativePath), "utf8");
  const lines = text.split(/\r?\n/);
  const items: T[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const location = `evaluation/${relativePath}:${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      throw new EvalDatasetError(`Invalid JSON at ${location}: ${errorMessage(cause)}`);
    }
    if (parsed === null || typeof parsed !== "object" || typeof (parsed as { id?: unknown }).id !== "string") {
      throw new EvalDatasetError(`Missing string 'id' at ${location}.`);
    }
    const item = parsed as T;
    if (seen.has(item.id)) {
      throw new EvalDatasetError(`Duplicate id '${item.id}' at ${location}.`);
    }
    seen.add(item.id);
    items.push(item);
  }
  return items;
}
