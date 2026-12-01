/**
 * Check public module entry points and actual ESM runtime dependencies.
 *
 * Source ASTs supply all dependency sites (including erased types). The final
 * TypeScript transformer supplies runtime phases without writing build output.
 * Run: node scripts/check-module-graph.mjs
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_FILE), "..");

/**
 * @typedef {{imported:string, local?:string, typeOnly:boolean}} Binding
 * @typedef {{name:string, namespace:"type"|"value"|"either"}} RequiredExport
 * @typedef {{from:string,to:string|null,specifier:string,line:number,column:number,
 *   syntax:string,typeOnly:boolean,phase:"erased"|"eager"|"dynamic",
 *   bindings:Binding[],requiredExports:RequiredExport[],expression?:string,
 *   enclosingFunction?:string}} DependencyEdge
 * @typedef {{members:string[],witness:DependencyEdge[]}} DependencyCycle
 * @typedef {{code:string,path:string,line:number,column:number,message:string,
 *   witness?:DependencyEdge[]}} ModuleDiagnostic
 */

export const MODULE_POLICY = Object.freeze({
  dynamicEntries: Object.freeze([
    Object.freeze({ from: "src/cli.ts", expression: "import(entryUrl)", enclosingFunction: "launchTuiFromDefaultEntry", reason: "CLI resolves the installed TUI entry" }),
    Object.freeze({ from: "external/opentui/main.tsx", specifier: "../../src/cli.js", target: "src/cli.ts", reason: "Direct TUI entry delegates command-line parsing to CLI" }),
  ]),
});

const normalize = (file) => path.resolve(file);
const posix = (file) => file.split(path.sep).join("/");
const scopeOf = (file) => file.startsWith("src/") ? "src"
  : file.startsWith("external/opentui/forked/") ? "vendor"
    : file.startsWith("external/opentui/") ? "app"
      : file.startsWith("tests/") ? "test" : "other";
const moduleOf = (file) => /^src\/([^/]+)\//.exec(file)?.[1] ?? null;
const isModuleBarrel = (file) => /^src\/[^/]+\/index\.ts$/.test(file);
const isRootBarrel = (file) => file === "src/index.ts";
const isImplementation = (file) => /\.(?:[cm]?ts|tsx)$/.test(file) && !/\.d\.[cm]?ts$/.test(file);
const literal = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
const exportedName = (node) => ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : null;

function cycleComponents(nodes, graphEdges) {
  const graph = new Map(nodes.map((node) => [node, []]));
  for (const edge of graphEdges) {
    if (graph.has(edge.fromKey) && graph.has(edge.toKey)) graph.get(edge.fromKey).push(edge);
  }
  for (const edges of graph.values()) edges.sort((a, b) => `${a.toKey}:${a.site.from}:${a.site.line}`.localeCompare(`${b.toKey}:${b.site.from}:${b.site.line}`));
  const indices = new Map(), lows = new Map(), stack = [], onStack = new Set(), components = [];
  let next = 0;
  function visit(node) {
    indices.set(node, next);
    lows.set(node, next++);
    stack.push(node);
    onStack.add(node);
    for (const edge of graph.get(node)) {
      if (!indices.has(edge.toKey)) {
        visit(edge.toKey);
        lows.set(node, Math.min(lows.get(node), lows.get(edge.toKey)));
      } else if (onStack.has(edge.toKey)) lows.set(node, Math.min(lows.get(node), indices.get(edge.toKey)));
    }
    if (lows.get(node) === indices.get(node)) {
      const members = [];
      let member;
      do { member = stack.pop(); onStack.delete(member); members.push(member); } while (member !== node);
      if (members.length > 1 || graph.get(node).some((edge) => edge.toKey === node)) components.push(members.sort());
    }
  }
  for (const node of [...nodes].sort()) if (!indices.has(node)) visit(node);
  return components.map((members) => {
    // A BFS within the SCC produces one real, closed cycle, not an arbitrary
    // collection of internal edges mislabeled as a witness.
    const start = members[0], allowed = new Set(members), queue = [{ node: start, route: [] }], seen = new Set([start]);
    let witness = [];
    for (let cursor = 0; cursor < queue.length && witness.length === 0; cursor++) {
      const { node, route } = queue[cursor];
      for (const edge of graph.get(node)) {
        if (!allowed.has(edge.toKey)) continue;
        if (edge.toKey === start) { witness = [...route, edge.site]; break; }
        if (!seen.has(edge.toKey)) { seen.add(edge.toKey); queue.push({ node: edge.toKey, route: [...route, edge.site] }); }
      }
    }
    return { members, witness };
  }).sort((a, b) => a.members.join().localeCompare(b.members.join()));
}

/**
 * Analyze an existing TypeScript Program. Its host may be entirely in memory.
 * The Program must enable emit; this function always supplies a no-op writer.
 * @param {import("typescript").Program} program
 * @param {string} rootDir
 */
export function analyzeModuleGraph(program, rootDir) {
  const root = normalize(rootDir), checker = program.getTypeChecker();
  const rel = (file) => posix(path.relative(root, normalize(file)));
  const sources = program.getSourceFiles().filter((source) => ["src", "app", "vendor", "test"].includes(scopeOf(rel(source.fileName))));
  const sourceByPath = new Map(program.getSourceFiles().map((source) => [normalize(source.fileName), source]));
  const owned = sources.filter((source) => isImplementation(source.fileName));
  const sourceNames = new Set(owned.map((source) => rel(source.fileName)));
  const resolverHost = {
    ...ts.sys,
    fileExists: (file) => sourceByPath.has(normalize(file)) || ts.sys.fileExists(file),
    readFile: (file) => sourceByPath.get(normalize(file))?.text ?? ts.sys.readFile(file),
    directoryExists: (directory) => [...sourceByPath.keys()].some((file) => file.startsWith(`${normalize(directory)}${path.sep}`)) || (ts.sys.directoryExists?.(directory) ?? false),
    getCurrentDirectory: () => program.getCurrentDirectory(),
  };
  const resolutionCache = ts.createModuleResolutionCache(root, (file) => normalize(file), program.getCompilerOptions());
  /** @type {DependencyEdge[]} */
  const edges = [];
  /** @type {ModuleDiagnostic[]} */
  const diagnostics = [];
  const byOriginalNode = new WeakMap(), namespaceBindings = new Map(), runtimeExportNames = new Map(), nonLiteralImports = [], barrelUsage = [], publicExports = [];
  const locate = (source, node) => {
    const point = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { path: rel(source.fileName), line: point.line + 1, column: point.character + 1 };
  };
  const issue = (code, source, node, message) => diagnostics.push({ code, ...locate(source, node), message });
  const resolveTarget = (source, node, specifier) => {
    const resolved = ts.resolveModuleName(specifier, source.fileName, program.getCompilerOptions(), resolverHost, resolutionCache).resolvedModule;
    if (!resolved) {
      const isLocal = specifier.startsWith(".") || path.isAbsolute(specifier);
      const vendorInternal = scopeOf(rel(source.fileName)) === "vendor" && (!isLocal || !path.resolve(path.dirname(source.fileName), specifier).startsWith(`${path.join(root, "src")}${path.sep}`));
      if (isLocal && !vendorInternal) issue("UNRESOLVED_LOCAL_IMPORT", source, node, `无法解析本地导入${specifier}`);
      return null;
    }
    return rel(resolved.resolvedFileName);
  };
  const enclosingFunction = (node) => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isFunctionDeclaration(parent)) return parent.name?.text;
    }
    return undefined;
  };
  const addEdge = (source, node, specifierNode, syntax, bindings = [], typeOnly = false, requiredExports = []) => {
    const specifier = literal(specifierNode), location = locate(source, node);
    const edge = {
      from: location.path, to: resolveTarget(source, node, specifier), specifier,
      line: location.line, column: location.column, syntax, typeOnly, phase: "erased",
      bindings, requiredExports,
    };
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) edge.expression = node.getText(source).replace(/\s+/g, "");
    edges.push(edge);
    byOriginalNode.set(node, edge);
    byOriginalNode.set(specifierNode, edge);
    return edge;
  };
  const bindNamespace = (name, edge, typeOnly = false) => {
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol) namespaceBindings.set(symbol, { edge, typeOnly });
  };
  const recordDynamicAccess = (node, edge) => {
    let expression = node;
    while (expression.parent && (ts.isAwaitExpression(expression.parent) || ts.isParenthesizedExpression(expression.parent))) expression = expression.parent;
    const parent = expression.parent;
    if (parent && ts.isVariableDeclaration(parent) && parent.initializer === expression) {
      if (ts.isObjectBindingPattern(parent.name)) {
        for (const binding of parent.name.elements) {
          if (binding.dotDotDotToken) continue;
          const name = exportedName(binding.propertyName ?? binding.name);
          if (name) edge.requiredExports.push({ name, namespace: "value" });
        }
      } else if (ts.isIdentifier(parent.name)) bindNamespace(parent.name, edge);
    } else if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === expression) {
      edge.requiredExports.push({ name: parent.name.text, namespace: "value" });
    } else if (parent && ts.isElementAccessExpression(parent) && parent.expression === expression && literal(parent.argumentExpression)) {
      edge.requiredExports.push({ name: literal(parent.argumentExpression), namespace: "value" });
    }
  };

  for (const source of sources) {
    function visit(node) {
      if (ts.isImportDeclaration(node)) {
        const bindings = [], clause = node.importClause;
        if (clause?.name) bindings.push({ imported: "default", local: clause.name.text, typeOnly: Boolean(clause.isTypeOnly) });
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const item of clause.namedBindings.elements) bindings.push({ imported: (item.propertyName ?? item.name).text, local: item.name.text, typeOnly: Boolean(clause.isTypeOnly || item.isTypeOnly) });
        } else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bindings.push({ imported: "*", local: clause.namedBindings.name.text, typeOnly: Boolean(clause.isTypeOnly) });
        const edge = addEdge(source, node, node.moduleSpecifier, clause ? "import" : "sideEffect", bindings, Boolean(clause?.isTypeOnly) || (bindings.length > 0 && bindings.every((binding) => binding.typeOnly)), bindings.filter((binding) => binding.imported !== "*").map((binding) => ({ name: binding.imported, namespace: "either" })));
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bindNamespace(clause.namedBindings.name, edge, Boolean(clause.isTypeOnly));
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        const bindings = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.map((item) => ({ imported: (item.propertyName ?? item.name).text, local: item.name.text, typeOnly: Boolean(node.isTypeOnly || item.isTypeOnly) })) : [];
        addEdge(source, node, node.moduleSpecifier, "reexport", bindings, Boolean(node.isTypeOnly) || (bindings.length > 0 && bindings.every((binding) => binding.typeOnly)), bindings.map((binding) => ({ name: binding.imported, namespace: "either" })));
      } else if (ts.isImportTypeNode(node)) {
        const argument = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : null;
        if (literal(argument) !== null) {
          let qualifier = node.qualifier;
          while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;
          const required = qualifier && ts.isIdentifier(qualifier) ? [{ name: qualifier.text, namespace: node.isTypeOf ? "value" : "type" }] : [];
          addEdge(source, node, argument, "importType", [], true, required);
        }
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && literal(node.moduleReference.expression) !== null) {
        const edge = addEdge(source, node, node.moduleReference.expression, "importEquals", [{ imported: "*", local: node.name.text, typeOnly: Boolean(node.isTypeOnly) }], Boolean(node.isTypeOnly));
        byOriginalNode.set(node.moduleReference, edge);
        bindNamespace(node.name, edge, Boolean(node.isTypeOnly));
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        if (literal(node.arguments[0]) !== null) {
          const edge = addEdge(source, node, node.arguments[0], node.expression.kind === ts.SyntaxKind.ImportKeyword ? "dynamicImport" : "require");
          recordDynamicAccess(node, edge);
        } else if (["src", "app"].includes(scopeOf(rel(source.fileName)))) {
          nonLiteralImports.push({ ...locate(source, node), expression: node.getText(source).replace(/\s+/g, ""), enclosingFunction: enclosingFunction(node) });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  // Track actual namespace members, including `const mod = await import(...)`.
  for (const source of sources) {
    function visit(node) {
      let base, member, namespace = "value";
      if (ts.isPropertyAccessExpression(node)) { base = node.expression; member = node.name.text; }
      else if (ts.isElementAccessExpression(node) && literal(node.argumentExpression) !== null) { base = node.expression; member = literal(node.argumentExpression); }
      else if (ts.isQualifiedName(node)) {
        base = node.left; member = node.right.text; namespace = "type";
        let parent = node.parent;
        while (parent && ts.isQualifiedName(parent)) parent = parent.parent;
        if (parent && ts.isTypeQueryNode(parent)) namespace = "value";
      }
      if (base && ts.isIdentifier(base)) {
        const binding = namespaceBindings.get(checker.getSymbolAtLocation(base));
        if (binding) binding.edge.requiredExports.push({ name: member, namespace });
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  const markRuntime = (node, phase) => {
    let original = ts.getOriginalNode(node);
    let edge;
    while (original && !ts.isSourceFile(original)) {
      edge = byOriginalNode.get(original);
      if (edge) break;
      original = original.parent;
    }
    if (edge) {
      edge.phase = phase;
      const runtimeNames = new Set();
      if (ts.isImportDeclaration(node) && node.importClause) {
        if (node.importClause.name) runtimeNames.add("default");
        if (node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
          for (const binding of node.importClause.namedBindings.elements) runtimeNames.add((binding.propertyName ?? binding.name).text);
        }
      } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        const exported = runtimeExportNames.get(edge.from) ?? new Set();
        for (const binding of node.exportClause.elements) {
          runtimeNames.add((binding.propertyName ?? binding.name).text);
          exported.add(binding.name.text);
        }
        runtimeExportNames.set(edge.from, exported);
      }
      for (const required of edge.requiredExports) if (runtimeNames.has(required.name)) required.namespace = "value";
      return;
    }
    // Synthetic JSX/npm helper imports need no local source edge. A real local
    // runtime import without an original node is an analysis error, not line 1.
    const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? literal(node.moduleSpecifier) : ts.isCallExpression(node) ? literal(node.arguments[0]) : null;
    if (specifier?.startsWith(".") && scopeOf(rel(node.getSourceFile().fileName)) !== "vendor") {
      diagnostics.push({ code: "RUNTIME_ORIGIN_MISSING", path: rel(node.getSourceFile().fileName), line: 1, column: 1, message: `运行期依赖缺少原始AST节点：${specifier}` });
    }
  };
  const after = () => (source) => {
    function visit(node) {
      if (ts.isImportEqualsDeclaration(ts.getOriginalNode(node))) markRuntime(node, "eager");
      else if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) markRuntime(node, "eager");
      else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) markRuntime(node, "dynamic");
      else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") markRuntime(node, "eager");
      ts.forEachChild(node, visit);
    }
    visit(source);
    return source;
  };
  const emitted = program.emit(undefined, () => {}, undefined, false, { after: [after] });
  if (program.getCompilerOptions().noEmit || emitted.emitSkipped) diagnostics.push({ code: "EMIT_SKIPPED", path: "tsconfig.json", line: 1, column: 1, message: "分析Program必须设置noEmit:false，内存emit未执行" });
  for (const item of [...program.getOptionsDiagnostics(), ...program.getSyntacticDiagnostics()]) {
    if (item.file && !sourceNames.has(rel(item.file.fileName))) continue;
    const point = item.file && item.start !== undefined ? item.file.getLineAndCharacterOfPosition(item.start) : { line: 0, character: 0 };
    diagnostics.push({ code: `TS${item.code}`, path: item.file ? rel(item.file.fileName) : "tsconfig.json", line: point.line + 1, column: point.character + 1, message: ts.flattenDiagnosticMessageText(item.messageText, "\n") });
  }

  const modules = [...new Set(owned.map((source) => moduleOf(rel(source.fileName))).filter(Boolean))].sort();
  const barriers = owned.filter((source) => isModuleBarrel(rel(source.fileName)) || isRootBarrel(rel(source.fileName)));
  for (const module of modules) if (!sourceNames.has(`src/${module}/index.ts`)) diagnostics.push({ code: "MISSING_MODULE_INDEX", path: `src/${module}/index.ts`, line: 1, column: 1, message: `模块${module}缺少公共index.ts` });
  for (const source of barriers) {
    const sourcePath = rel(source.fileName);
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
        issue("INVALID_BARREL", source, statement, "barrel只能包含具名re-export，不允许实现、副作用或export *");
        continue;
      }
      const edge = byOriginalNode.get(statement);
      if (!edge?.to) continue;
      if (isRootBarrel(sourcePath)) {
        if (!isModuleBarrel(edge.to) && edge.to !== "src/env.ts") issue("ROOT_BARREL_TARGET", source, statement, "src/index.ts只能聚合各模块index.ts与env.ts");
      } else if (moduleOf(edge.to) !== moduleOf(sourcePath)) issue("BARREL_CROSS_MODULE", source, statement, "模块barrel只能重导出本模块文件");
    }
    const symbol = checker.getSymbolAtLocation(source), names = [];
    if (symbol) for (const item of checker.getExportsOfModule(symbol)) {
      let resolved = item;
      if (item.flags & ts.SymbolFlags.Alias) resolved = checker.getAliasedSymbol(item);
      names.push({ name: item.getName(), type: Boolean(resolved.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Namespace)), value: runtimeExportNames.get(sourcePath)?.has(item.getName()) ?? false });
    }
    publicExports.push({ path: sourcePath, exports: names.sort((a, b) => a.name.localeCompare(b.name)) });
    const inbound = edges.filter((edge) => edge.to === sourcePath && moduleOf(edge.from) !== moduleOf(sourcePath) && scopeOf(edge.from) !== "test");
    barrelUsage.push({ path: sourcePath, eager: inbound.filter((edge) => edge.phase === "eager").length, dynamic: inbound.filter((edge) => edge.phase === "dynamic").length, erased: inbound.filter((edge) => edge.phase === "erased").length });
  }
  const graphFiles = owned.map((source) => rel(source.fileName)).filter((file) => ["src", "app"].includes(scopeOf(file)));
  const graphSet = new Set(graphFiles);
  const runtimeEdges = edges.filter((edge) => edge.phase === "eager" && graphSet.has(edge.from) && graphSet.has(edge.to));
  const dynamicEdges = edges.filter((edge) => edge.phase === "dynamic" && graphSet.has(edge.from) && graphSet.has(edge.to));
  const fileEdges = runtimeEdges.map((edge) => ({ fromKey: edge.from, toKey: edge.to, site: edge }));
  const moduleEdges = runtimeEdges.filter((edge) => moduleOf(edge.from) && moduleOf(edge.to) && moduleOf(edge.from) !== moduleOf(edge.to)).map((edge) => ({ fromKey: moduleOf(edge.from), toKey: moduleOf(edge.to), site: edge }));
  return {
    rootDir: root, sourceFiles: graphFiles.sort(), modules, edges, runtimeEdges, diagnostics,
    fileCycles: cycleComponents(graphFiles, fileEdges),
    moduleCycles: cycleComponents(modules, moduleEdges),
    dynamicCycles: cycleComponents(graphFiles, [...fileEdges, ...dynamicEdges.map((edge) => ({ fromKey: edge.from, toKey: edge.to, site: edge }))]),
    barrelUsage: barrelUsage.sort((a, b) => a.path.localeCompare(b.path)), publicExports,
    nonLiteralImports,
  };
}

/** @param {ReturnType<typeof analyzeModuleGraph>} analysis */
export function validateModuleGraph(analysis, policy = MODULE_POLICY) {
  /** @type {ModuleDiagnostic[]} */
  const issues = [...analysis.diagnostics];
  const publicMap = new Map(analysis.publicExports.map((item) => [item.path, new Map(item.exports.map((symbol) => [symbol.name, symbol]))]));
  const isEntry = (record) => (policy.dynamicEntries ?? []).some((entry) => entry.from === (record.from ?? record.path)
    && (entry.expression ? entry.expression === record.expression && entry.enclosingFunction === record.enclosingFunction
      : record.syntax === "dynamicImport" && entry.specifier === record.specifier && entry.target === record.to));
  for (const item of analysis.nonLiteralImports) if (!isEntry(item)) issues.push({ code: "NON_LITERAL_IMPORT", path: item.path, line: item.line, column: item.column, message: `无法静态解析导入表达式${item.expression}` });
  for (const edge of analysis.edges) {
    if (!edge.to || scopeOf(edge.to) !== "src") continue;
    const fromScope = scopeOf(edge.from);
    if (fromScope === "test" || fromScope === "other") continue;
    const add = (code, message) => issues.push({ code, path: edge.from, line: edge.line, column: edge.column, message });
    if (edge.to === "src/env.ts") continue;
    if (edge.to === "src/cli.ts" || edge.to === "src/index.ts") {
      if (!isEntry(edge)) add("ROOT_ENTRY_IMPORT", `业务模块不得反向依赖根入口${edge.to}`);
      continue;
    }
    const crosses = fromScope !== "src" || moduleOf(edge.from) !== moduleOf(edge.to);
    if (crosses && !isModuleBarrel(edge.to)) add("DEEP_CROSS_MODULE_IMPORT", `跨模块引用必须通过src/${moduleOf(edge.to)}/index.ts：${edge.specifier}`);
    if (!crosses && !isRootBarrel(edge.from)) continue;
    const targetBarrel = isModuleBarrel(edge.to) ? edge.to : `src/${moduleOf(edge.to)}/index.ts`;
    const exported = publicMap.get(targetBarrel);
    for (const required of edge.requiredExports) {
      const symbol = exported?.get(required.name);
      if (!symbol || (required.namespace === "type" && !symbol.type) || (required.namespace === "value" && !symbol.value)) {
        add("MISSING_PUBLIC_EXPORT", `${targetBarrel}缺少${required.namespace}导出${required.name}`);
      }
    }
  }
  for (const [label, code, cycles] of [["文件", "FILE_RUNTIME_CYCLE", analysis.fileCycles], ["目录聚合", "MODULE_RUNTIME_CYCLE", analysis.moduleCycles]]) {
    for (const cycle of cycles) {
      const first = cycle.witness[0];
      issues.push({ code, path: first.from, line: first.line, column: first.column, message: `${label}运行期环：${cycle.members.join(" -> ")}`, witness: cycle.witness });
    }
  }
  const seen = new Set();
  return issues.filter((item) => {
    const key = `${item.code}:${item.path}:${item.line}:${item.column}:${item.message}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column || a.code.localeCompare(b.code));
}

function main() {
  const configs = ["tsconfig.json", "tsconfig.tui.json"].map((name) => {
    const filename = path.join(DEFAULT_ROOT, name), config = ts.readConfigFile(filename, ts.sys.readFile);
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, DEFAULT_ROOT, undefined, filename);
    if (parsed.errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(parsed.errors, { getCurrentDirectory: () => DEFAULT_ROOT, getCanonicalFileName: (file) => file, getNewLine: () => "\n" }));
    return parsed;
  });
  const tests = ts.sys.readDirectory(path.join(DEFAULT_ROOT, "tests"), [".ts", ".tsx"]);
  const program = ts.createProgram([...new Set([...configs.flatMap((config) => config.fileNames), ...tests])], {
    ...configs[0].options, ...configs[1].options, noEmit: false, noEmitOnError: false,
    declaration: false, declarationMap: false, sourceMap: false, incremental: false,
  });
  const analysis = analyzeModuleGraph(program, DEFAULT_ROOT), issues = validateModuleGraph(analysis);
  if (issues.length) {
    console.error(`模块图检查失败：${issues.length}项`);
    for (const issue of issues) {
      console.error(`  ${issue.path}:${issue.line}:${issue.column} [${issue.code}] ${issue.message}`);
      for (const edge of issue.witness ?? []) console.error(`    ${edge.from}:${edge.line} -> ${edge.to}`);
    }
    process.exitCode = 1;
  } else console.log(`模块图检查通过：${analysis.modules.length}个模块，${analysis.sourceFiles.length}个文件，eager文件环0个、目录聚合环0个。`);
  if (analysis.dynamicCycles.length) console.log(`延迟依赖图另有${analysis.dynamicCycles.length}个SCC（不等同于初始化环）。`);
  for (const entry of analysis.nonLiteralImports) console.log(`动态入口记录：${entry.path}:${entry.line} ${entry.expression}`);
}

// Importing the analyzer in tests never runs the CLI or reads the project.
if (process.argv[1] && normalize(process.argv[1]) === normalize(SCRIPT_FILE)) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
