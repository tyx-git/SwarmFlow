import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");
const ERRORS_FILE = path.join(SRC, "lib", "errors.ts");
/** 这两处直接处理 unknown 值，需要保留 instanceof 判断本身。 */
const INSTANCEOF_ALLOWED = new Set([
  ERRORS_FILE,
  path.join(SRC, "logging", "logger.ts"),
  path.join(SRC, "providers", "usage.ts"),
]);

function sourceFiles(dir = SRC, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

function offenders(pattern: RegExp, allowed?: Set<string>): string[] {
  const hits: string[] = [];
  for (const file of sourceFiles()) {
    if (file === ERRORS_FILE || allowed?.has(file)) continue;
    readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
      if (pattern.test(line)) hits.push(`${path.relative(ROOT, file)}:${index + 1}`);
    });
  }
  return hits;
}

describe("throw layer conventions", () => {
  it("throws only SystemError-derived errors", () => {
    expect(offenders(/\bnew (?:Error|TypeError)\s*\(/)).toEqual([]);
    expect(offenders(/class\s+\w+\s+extends\s+Error\b/)).toEqual([]);
  });

  it("declares every error code literal in the enum", () => {
    const values = [...readFileSync(ERRORS_FILE, "utf8").matchAll(/= "([A-Z0-9_]+)"/g)].map((match) => match[1]);
    expect(values).toHaveLength(20);
    expect(offenders(new RegExp(`"(${values.join("|")})"`))).toEqual([]);
  });

  it("imports @fastify/error only from the helper module", () => {
    expect(offenders(/from "@fastify\/error"/)).toEqual([]);
  });

  it("never subclasses SystemError", () => {
    expect(offenders(/class\s+\w+\s+extends\s+SystemError\b/)).toEqual([]);
  });

  it("decodes the failure prefix only at the message import boundary", () => {
    expect(offenders(/startsWith\("Error: /)).toEqual([]);
  });

  it("reads error messages only through errorMessage", () => {
    expect(offenders(/instanceof Error\s*\?\s*[^:]+\.message\s*:/, INSTANCEOF_ALLOWED)).toEqual([]);
  });
});
