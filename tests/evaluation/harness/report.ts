// 指标报告：每个评测套件在自己的 afterAll 里落地一份 <suite>.json，
// 然后按当前目录下的所有 JSON 重建 report.md —— 重建而不是追加，
// 这样反复运行不会堆出几十份重复章节，并行跑多个套件也不会互相覆盖。
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface Gate {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SuiteReport {
  title: string;
  metrics: Record<string, number | string | string[]>;
  gates: Gate[];
}

export function checkMin(name: string, actual: number, minimum: number): Gate {
  return { name, ok: actual >= minimum, detail: `${format(actual)} >= ${format(minimum)}` };
}

export function checkMax(name: string, actual: number, maximum: number): Gate {
  return { name, ok: actual <= maximum, detail: `${format(actual)} <= ${format(maximum)}` };
}

export function checkEqual(name: string, actual: unknown, expected: unknown): Gate {
  return {
    name,
    ok: JSON.stringify(actual) === JSON.stringify(expected),
    detail: `${JSON.stringify(actual)} == ${JSON.stringify(expected)}`,
  };
}

function format(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4);
}

export function reportDir(): string {
  return resolve(process.cwd(), ".tmp", "eval");
}

export function writeSuiteReport(suite: string, report: SuiteReport): string {
  const dir = reportDir();
  mkdirSync(dir, { recursive: true });
  const jsonPath = join(dir, `${suite}.json`);
  writeFileSync(
    jsonPath,
    `${JSON.stringify({ suite, generatedAt: new Date().toISOString(), ...report }, null, 2)}\n`,
    "utf8",
  );
  rebuildMarkdown(dir);
  return jsonPath;
}

function rebuildMarkdown(dir: string): void {
  const suites = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => readFileSync(join(dir, file), "utf8"));
  const sections = suites.map((text) => {
    const report = JSON.parse(text) as SuiteReport & { suite: string };
    return renderMarkdown(report.suite, report);
  });
  const markdown = ["# 评测报告", "", "每次运行重建；单套件明细见同目录 `<suite>.json`。", "", ...sections].join("\n");
  // 多个套件可能在不同 worker 里同时重建，直接写目标文件：内容整体由最后一次写入决定，
  // 不做临时文件 + rename（并发下会互相抢同一个临时名，导致 ENOENT）。
  writeFileSync(join(dir, "report.md"), markdown, "utf8");
}

function renderMarkdown(suite: string, report: SuiteReport & { generatedAt?: string }): string {
  const lines: string[] = [];
  lines.push(`## ${report.title}`, "");
  lines.push(`- suite: \`${suite}\``);
  lines.push(`- generatedAt: ${report.generatedAt ?? new Date().toISOString()}`, "");
  lines.push("| 指标 | 值 |", "| --- | --- |");
  for (const [key, value] of Object.entries(report.metrics)) {
    lines.push(`| ${key} | ${Array.isArray(value) ? value.join(", ") : String(value)} |`);
  }
  lines.push("", "| 门禁 | 结果 | 明细 |", "| --- | --- | --- |");
  for (const gate of report.gates) {
    lines.push(`| ${gate.name} | ${gate.ok ? "PASS" : "FAIL"} | ${gate.detail} |`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}
