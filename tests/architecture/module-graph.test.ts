import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { analyzeModuleGraph, validateModuleGraph } from "../../scripts/check-module-graph.mjs";

const FIXTURE_ROOT = path.resolve(process.cwd(), ".dsh", "__module_graph_virtual__");

/** Nothing in this compiler host is created on disk, including package.json. */
function createVirtualProgram(files: Record<string, string>, extraOptions: ts.CompilerOptions = {}) {
  const sources = new Map(Object.entries({ "package.json": '{"type":"module"}', ...files })
    .map(([file, text]) => [path.resolve(FIXTURE_ROOT, file), text]));
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noLib: true,
    types: [],
    noEmit: false,
    noEmitOnError: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    incremental: false,
    ...extraOptions,
  };
  const host = ts.createCompilerHost(options);
  host.fileExists = (file) => sources.has(path.resolve(file));
  host.readFile = (file) => sources.get(path.resolve(file));
  host.directoryExists = (directory) => [...sources.keys()].some((file) => file.startsWith(`${path.resolve(directory)}${path.sep}`));
  host.getDirectories = (directory) => [...new Set([...sources.keys()]
    .filter((file) => file.startsWith(`${path.resolve(directory)}${path.sep}`))
    .map((file) => path.relative(directory, file).split(path.sep)[0]))];
  host.getCurrentDirectory = () => FIXTURE_ROOT;
  host.getCanonicalFileName = (file) => path.resolve(file);
  host.useCaseSensitiveFileNames = () => true;
  host.realpath = (file) => path.resolve(file);
  host.getSourceFile = (file, version) => {
    const text = sources.get(path.resolve(file));
    return text === undefined ? undefined : ts.createSourceFile(file, text, version, true);
  };
  host.writeFile = () => { throw new Error("analysis attempted a disk write"); };
  const roots = [...sources.keys()].filter((file) => /\.(?:ts|tsx)$/.test(file));
  return ts.createProgram(roots, options, host);
}

function fixture(files: Record<string, string>, options?: ts.CompilerOptions) {
  return analyzeModuleGraph(createVirtualProgram(files, options), FIXTURE_ROOT);
}

const B = {
  "src/b/index.ts": 'export { f, type B, type C, type D } from "./data.js";',
  "src/b/data.ts": "export const f = () => 1; export interface B {} export interface C {} export interface D {}",
};

describe("module dependency analysis", () => {
  it("erases whole/inline/inferred types and type queries without calling the host writer", () => {
    const analysis = fixture({
      ...B,
      "src/a/index.ts": 'export type { Result } from "./use.js";',
      "src/a/use.ts": [
        'import type { B } from "../b/index.js";',
        'import { type C } from "../b/index.js";',
        'import { D } from "../b/index.js";',
        'export type { B } from "../b/index.js";',
        'export type * from "../b/index.js";',
        'export type T = import("../b/index.js").B;',
        'export type V = typeof import("../b/index.js").f;',
        "export type Result = B & C & D;",
      ].join("\n"),
    });
    const edges = analysis.edges.filter((edge) => edge.from === "src/a/use.ts");
    expect(edges.map((edge) => [edge.line, edge.phase, edge.syntax])).toEqual([
      [1, "erased", "import"], [2, "erased", "import"], [3, "erased", "import"],
      [4, "erased", "reexport"], [5, "erased", "reexport"],
      [6, "erased", "importType"], [7, "erased", "importType"],
    ]);
    expect(edges[2].typeOnly).toBe(false);
    expect(edges[5].requiredExports).toEqual([{ name: "B", namespace: "type" }]);
    expect(edges[6].requiredExports).toEqual([{ name: "f", namespace: "value" }]);
    expect(analysis.fileCycles).toEqual([]);
    expect(validateModuleGraph(analysis)).toEqual([]);
  });

  it("keeps value/mixed imports at their own source site when specifiers repeat", () => {
    const analysis = fixture({
      ...B,
      "src/a/index.ts": 'export { value, type T } from "./use.js";',
      "src/a/use.ts": [
        'import type { B } from "../b/index.js";',
        'import { f, type C } from "../b/index.js";',
        "export const value = f(); export type T = B & C;",
      ].join("\n"),
    });
    const edges = analysis.edges.filter((edge) => edge.from === "src/a/use.ts");
    expect(edges.map((edge) => [edge.line, edge.phase])).toEqual([[1, "erased"], [2, "eager"]]);
    expect(edges[1].bindings).toEqual([
      { imported: "f", local: "f", typeOnly: false }, { imported: "C", local: "C", typeOnly: true },
    ]);
    expect(validateModuleGraph(analysis)).toEqual([]);
  });

  it("includes side effects, named/star/namespace reexports, and complete barrel chains", () => {
    const analysis = fixture({
      ...B,
      "src/a/index.ts": 'export { f } from "./use.js";',
      "src/a/use.ts": [
        'import "../b/index.js";',
        'export { f } from "../b/index.js";',
        'export * from "../b/index.js";',
        'export * as b from "../b/index.js";',
      ].join("\n"),
    });
    expect(analysis.edges.filter((edge) => edge.from === "src/a/use.ts").map((edge) => [edge.line, edge.phase])).toEqual([
      [1, "eager"], [2, "eager"], [3, "eager"], [4, "eager"],
    ]);
    expect(analysis.runtimeEdges.map((edge) => `${edge.from}->${edge.to}`)).toContain("src/b/index.ts->src/b/data.ts");
    expect(validateModuleGraph(analysis)).toEqual([]);
  });

  it("checks literal dynamic access separately from type queries and flags unknown expressions", () => {
    const files = {
      ...B,
      "src/a/index.ts": 'export { go } from "./use.js";',
      "src/a/use.ts": [
        "export async function go() {",
        '  const { f } = await import("../b/index.js");',
        '  const mod = await import("../b/index.js");',
        '  return f() + mod.f() + (await import("../b/index.js")).f();',
        "}",
        'export type V = typeof import("../b/index.js").f;',
      ].join("\n"),
    };
    const analysis = fixture(files);
    const edges = analysis.edges.filter((edge) => edge.from === "src/a/use.ts");
    expect(edges.map((edge) => edge.phase)).toEqual(["dynamic", "dynamic", "dynamic", "erased"]);
    expect(edges.slice(0, 3).map((edge) => edge.requiredExports)).toEqual([
      [{ name: "f", namespace: "value" }], [{ name: "f", namespace: "value" }], [{ name: "f", namespace: "value" }],
    ]);
    expect(validateModuleGraph(analysis)).toEqual([]);
    const missing = fixture({ ...files, "src/b/index.ts": 'export type { B } from "./data.js";' });
    expect(validateModuleGraph(missing).filter((issue) => issue.code === "MISSING_PUBLIC_EXPORT").map((issue) => issue.line)).toEqual([2, 3, 4, 6]);
    const unknown = fixture({ "src/a/index.ts": 'export async function go(target: string) { return import(target); }' });
    expect(validateModuleGraph(unknown).map((issue) => issue.code)).toContain("NON_LITERAL_IMPORT");
  });

  it("retains import-equals/require and supports typeof on type-only function imports", () => {
    const analysis = fixture({
      ...B,
      "src/a/index.ts": 'export { result, type F } from "./use.js";',
      "src/a/use.ts": [
        'import type { f } from "../b/index.js";',
        'import b = require("../b/index.js");',
        'const direct = require("../b/index.js");',
        "export const result = b.f() + direct.f(); export type F = typeof f;",
      ].join("\n"),
    });
    expect(analysis.edges.filter((edge) => edge.from === "src/a/use.ts").map((edge) => [edge.line, edge.phase, edge.syntax])).toEqual([
      [1, "erased", "import"], [2, "eager", "importEquals"], [3, "eager", "require"],
    ]);
    expect(validateModuleGraph(analysis)).toEqual([]);
  });

  it("detects same-module cycles, direct self imports, and real closed source-line witnesses", () => {
    const analysis = fixture({
      "src/a/index.ts": 'export { a } from "./a.js";',
      "src/a/a.ts": 'import { b } from "./b.js"; export function a() { return b(); }',
      "src/a/b.ts": 'import { a } from "./a.js"; export function b() { return a(); }',
    });
    expect(analysis.fileCycles.map((cycle) => cycle.members)).toEqual([["src/a/a.ts", "src/a/b.ts"]]);
    expect(analysis.moduleCycles).toEqual([]);
    expect(analysis.fileCycles[0].witness.map((edge) => [edge.from, edge.line, edge.to])).toEqual([
      ["src/a/a.ts", 1, "src/a/b.ts"], ["src/a/b.ts", 1, "src/a/a.ts"],
    ]);
    expect(validateModuleGraph(analysis).map((issue) => issue.code)).toEqual(["FILE_RUNTIME_CYCLE"]);
    const self = fixture({ "src/a/index.ts": 'export { value } from "./self.js";', "src/a/self.ts": 'import "./self.js"; export const value = 1;' });
    expect(self.fileCycles[0].members).toEqual(["src/a/self.ts"]);
  });

  it("does not equate directory aggregation cycles with file loading cycles", () => {
    const analysis = fixture({
      "src/a/index.ts": 'export { a } from "./low.js";',
      "src/a/low.ts": "export const a = 1;",
      "src/a/high.ts": 'import { b } from "../b/index.js"; export const highA = b;',
      "src/b/index.ts": 'export { b } from "./low.js";',
      "src/b/low.ts": "export const b = 2;",
      "src/b/high.ts": 'import { a } from "../a/index.js"; export const highB = a;',
    });
    expect(analysis.fileCycles).toEqual([]);
    expect(analysis.moduleCycles.map((cycle) => cycle.members)).toEqual([["a", "b"]]);
    expect(analysis.moduleCycles[0].witness.map((edge) => edge.from)).toEqual(["src/a/high.ts", "src/b/high.ts"]);
    expect(validateModuleGraph(analysis).map((issue) => issue.code)).toEqual(["MODULE_RUNTIME_CYCLE"]);
  });

  it("checks every deep source edge even when a type is erased", () => {
    const files = {
      ...B,
      "src/a/index.ts": 'export { run } from "./use.js";',
      "src/a/use.ts": [
        'import { f } from "../b/data.js";',
        'import type { B } from "../b/data.js";',
        'export { f as other } from "../b/data.js";',
        'export type T = import("../b/data.js").B;',
        'export async function run() { return f() + (await import("../b/data.js")).f(); }',
      ].join("\n"),
    };
    const issues = validateModuleGraph(fixture(files)).filter((issue) => issue.code === "DEEP_CROSS_MODULE_IMPORT");
    expect(issues.map((issue) => issue.line)).toEqual([1, 2, 3, 4, 5]);
    expect(validateModuleGraph(fixture({ ...files, "src/a/use.ts": files["src/a/use.ts"].replaceAll("../b/data.js", "../b/index.js") }))).toEqual([]);
  });

  it.each([
    ["implementation", 'export const value = 1;'],
    ["side effect", 'import "./data.js";'],
    ["export star", 'export * from "./data.js";'],
    ["namespace export", 'export * as data from "./data.js";'],
  ])("rejects %s in a primary module barrel", (_name, text) => {
    const analysis = fixture({ "src/a/index.ts": text, "src/a/data.ts": "export const value = 1;" });
    expect(validateModuleGraph(analysis).map((issue) => [issue.code, issue.path, issue.line])).toContainEqual(["INVALID_BARREL", "src/a/index.ts", 1]);
  });

  it("allows env leaves and only module barrels in the root public API", () => {
    const files = {
      "src/env.ts": "export const VERSION = '1';",
      "src/a/index.ts": 'export { value } from "./use.js";',
      "src/a/use.ts": 'import { VERSION } from "../env.js"; export const value = VERSION;',
      "src/index.ts": 'export { value } from "./a/index.js"; export { VERSION } from "./env.js";',
    };
    expect(validateModuleGraph(fixture(files))).toEqual([]);
    const badRoot = fixture({ ...files, "src/index.ts": 'export { value } from "./a/use.js";' });
    expect(validateModuleGraph(badRoot).map((issue) => issue.code)).toContain("ROOT_BARREL_TARGET");
    const reverse = fixture({ ...files, "src/cli.ts": "export const main = () => 1;", "src/a/use.ts": 'import { main } from "../cli.js"; export const value = main();' });
    expect(validateModuleGraph(reverse).map((issue) => issue.code)).toContain("ROOT_ENTRY_IMPORT");
  });

  it("checks TUI/vendor-to-src integration while permitting internal test access", () => {
    const analysis = fixture({
      ...B,
      "tests/b.test.ts": 'import { f } from "../src/b/data.js"; export const result = f();',
      "external/opentui/app.tsx": 'import { f } from "../../src/b/data.js"; export const result = f();',
      "external/opentui/forked/adapter.ts": 'import { f } from "../../../src/b/data.js"; export const result = f();',
    });
    expect(validateModuleGraph(analysis).filter((issue) => issue.code === "DEEP_CROSS_MODULE_IMPORT").map((issue) => issue.path)).toEqual([
      "external/opentui/app.tsx", "external/opentui/forked/adapter.ts",
    ]);
    expect(analysis.sourceFiles).not.toContain("tests/b.test.ts");
    expect(analysis.sourceFiles).not.toContain("external/opentui/forked/adapter.ts");
  });

  it("resolves .js source specifiers and rejects missing local targets without treating npm as source", () => {
    const analysis = fixture({
      ...B,
      "src/a/index.ts": 'export { value } from "./use.js";',
      "src/a/use.ts": 'import { f } from "../b/index.js"; import x from "npm-package"; import "./missing.js"; export const value = f();',
    });
    expect(analysis.edges.find((edge) => edge.from === "src/a/use.ts" && edge.specifier === "../b/index.js")?.to).toBe("src/b/index.ts");
    expect(validateModuleGraph(analysis).filter((issue) => issue.code === "UNRESOLVED_LOCAL_IMPORT").map((issue) => issue.message)).toEqual(["无法解析本地导入./missing.js"]);
  });

  it("allows only the two documented entry handoffs, without allowing other unknown dynamic imports", () => {
    const analysis = fixture({
      "src/cli.ts": "export function launchTuiFromDefaultEntry(entryUrl: string) { return import(entryUrl); } export const main = () => 1;",
      "external/opentui/main.tsx": 'export async function start() { return (await import("../../src/cli.js")).main(); }',
    });
    expect(analysis.nonLiteralImports.map((item) => item.expression)).toEqual(["import(entryUrl)"]);
    expect(validateModuleGraph(analysis)).toEqual([]);
    expect(validateModuleGraph(analysis, { dynamicEntries: [] }).map((issue) => issue.code)).toEqual(["ROOT_ENTRY_IMPORT", "NON_LITERAL_IMPORT"]);
  });

  it("passes naturally after an actual cycle is removed and refuses a noEmit Program", () => {
    const files = {
      "src/a/index.ts": 'export { a } from "./a.js";',
      "src/a/a.ts": 'import { b } from "./b.js"; export const a = () => b();',
      "src/a/b.ts": 'import { a } from "./a.js"; export const b = () => a();',
    };
    expect(validateModuleGraph(fixture(files)).map((issue) => issue.code)).toEqual(["FILE_RUNTIME_CYCLE"]);
    expect(validateModuleGraph(fixture({ ...files, "src/a/b.ts": "export const b = () => 1;" }))).toEqual([]);
    expect(validateModuleGraph(fixture(files, { noEmit: true })).map((issue) => issue.code)).toContain("EMIT_SKIPPED");
  });
});

describe("current repository architecture", () => {
  it("has no eager file/module cycles or public-entry violations", () => {
    const root = process.cwd();
    const configs = ["tsconfig.json", "tsconfig.tui.json"].map((name) => {
      const filename = path.resolve(root, name);
      const config = ts.readConfigFile(filename, ts.sys.readFile);
      if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
      return ts.parseJsonConfigFileContent(config.config, ts.sys, root, undefined, filename);
    });
    const roots = [...new Set([...configs.flatMap((config) => config.fileNames), ...ts.sys.readDirectory(path.join(root, "tests"), [".ts", ".tsx"])])];
    const program = ts.createProgram(roots, {
      ...configs[0].options, ...configs[1].options, noEmit: false, noEmitOnError: false,
      declaration: false, declarationMap: false, sourceMap: false, incremental: false,
    });
    const analysis = analyzeModuleGraph(program, root);
    const violations = validateModuleGraph(analysis).map((issue) => `${issue.path}:${issue.line} ${issue.code} ${issue.message}`);
    expect(violations).toEqual([]);
    expect(analysis.fileCycles).toEqual([]);
    expect(analysis.moduleCycles).toEqual([]);
  }, 30_000);
});
