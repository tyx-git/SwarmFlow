import { join, relative, resolve, sep } from "node:path";

import { describe, expect, it } from "vitest";

import { normalizeSeparators, resolveToolPath, toDisplayPath } from "../../src/tools/share/scoping.js";

const ROOT = resolve(".");
const NATIVE_SEP = sep;

describe("scoping: separators", () => {
  it("normalizes both '/' and '\\' to the platform separator", () => {
    const expected = ["src", "tools", "linenum.ts"].join(NATIVE_SEP);
    expect(normalizeSeparators("src/tools/linenum.ts")).toBe(expected);
    expect(normalizeSeparators("src\\tools/linenum.ts")).toBe(expected);
  });
});

describe("scoping: resolveToolPath", () => {
  it("resolves relative paths against the workspace root", () => {
    const expected = join(ROOT, "src", "tools", "linenum.ts");
    expect(resolveToolPath("src/tools/linenum.ts", ROOT)).toBe(expected);
    expect(resolveToolPath("src\\tools\\linenum.ts", ROOT)).toBe(expected);
  });

  it("keeps absolute paths unchanged", () => {
    const absolute = join(ROOT, "a.txt");
    expect(resolveToolPath(absolute, ROOT)).toBe(resolve(absolute));
  });

  it("normalizes a workspace root written with the other separator", () => {
    const rootWithForwardSlashes = ROOT.split(NATIVE_SEP).join("/");
    expect(resolveToolPath("a.txt", rootWithForwardSlashes)).toBe(join(ROOT, "a.txt"));
    expect(resolveToolPath("a.txt", `${ROOT}${NATIVE_SEP}`)).toBe(join(ROOT, "a.txt"));
  });
});

describe("scoping: toDisplayPath", () => {
  it("returns a workspace-relative path for files inside", () => {
    const target = join(ROOT, "sub", "a.txt");
    expect(toDisplayPath(target, ROOT)).toBe(relative(ROOT, target));
    expect(toDisplayPath(target, ROOT)).toBe(["sub", "a.txt"].join(NATIVE_SEP));
  });

  it("returns '.' for the workspace root itself", () => {
    expect(toDisplayPath(ROOT, ROOT)).toBe(".");
  });

  it("returns an absolute path for targets outside the workspace", () => {
    const outside = process.platform === "win32" ? "D:\\other\\x.txt" : "/other/x.txt";
    expect(toDisplayPath(outside, ROOT)).toBe(resolve(outside));
  });

  it("returns an absolute path when the relative path escapes the root", () => {
    const escaped = resolve(ROOT, "..", "x.txt");
    expect(toDisplayPath(escaped, ROOT)).toBe(escaped);
  });

  it("accepts mixed separators in the target", () => {
    const target = join(ROOT, "sub", "a.txt");
    const mixed = target.split(NATIVE_SEP).join("/");
    expect(toDisplayPath(mixed, ROOT)).toBe(relative(ROOT, target));
  });
});
