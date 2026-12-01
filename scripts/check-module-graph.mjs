/**
 * 模块边界检查。
 *
 * 约定：
 * - `src/<module>/` 是模块，模块外只能通过 `src/<module>/index.ts` 引用；
 * - barrel 只 re-export 自己模块内的文件；
 * - 模块之间允许存在运行期环，但环的成员必须登记在 EXPECTED_CYCLES 里，
 *   新增环会让 CI 失败（说明重组引入了新的循环依赖）。
 *
 * 用法：node scripts/check-module-graph.mjs
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");

/** 已知并接受的运行期强连通分量（按模块名排序）。 */
const EXPECTED_CYCLES = [
  [
    "agents",
    "attachments",
    "auth",
    "browser-preview",
    "commands",
    "config",
    "context",
    "mcp",
    "models",
    "permissions",
    "prompts",
    "providers",
    "session",
    "storage",
    "tools",
    "ui",
  ],
];

const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "intools") continue;
      walk(full);
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
})(SRC);

const toPosix = (p) => p.split(path.sep).join("/");
const moduleOf = (file) => {
  const parts = toPosix(path.relative(SRC, file)).split("/");
  return parts.length > 1 ? parts[0] : null;
};

const IMPORT_RE =
  /import\s+(type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*\s+as\s+[\w$]+)?\s*from\s*["'](\.[^"']+)["']/g;

const resolveRelative = (from, spec) => {
  const base = path.resolve(path.dirname(from), spec);
  const candidates = base.endsWith(".js") ? [base.slice(0, -3) + ".ts"] : [base, `${base}.ts`];
  candidates.push(path.join(base, "index.ts"));
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
};

const modules = new Set();
for (const file of files) {
  const module = moduleOf(file);
  if (module) modules.add(module);
}

const errors = [];

for (const module of modules) {
  if (!fs.existsSync(path.join(SRC, module, "index.ts"))) {
    errors.push(`${module}: 缺少 index.ts barrel`);
  }
}

const edges = new Map();
for (const file of files) {
  const from = moduleOf(file);
  const source = fs.readFileSync(file, "utf8");
  IMPORT_RE.lastIndex = 0;
  let match;
  while ((match = IMPORT_RE.exec(source))) {
    const [, typeOnly, spec] = match;
    const target = resolveRelative(file, spec);
    if (!target) continue;
    const to = moduleOf(target);
    if (!to) continue;

    if (path.basename(file) === "index.ts" && from && to !== from) {
      errors.push(`${toPosix(path.relative(ROOT, file))}: barrel 不应引用其它模块（${to}）`);
    }
    if (!from || from === to) continue;
    if (!typeOnly) {
      if (!edges.has(from)) edges.set(from, new Set());
      edges.get(from).add(to);
    }
  }
}

let index = 0;
const indices = new Map();
const low = new Map();
const stack = [];
const onStack = new Set();
const sccs = [];

const strongConnect = (node) => {
  indices.set(node, index);
  low.set(node, index);
  index += 1;
  stack.push(node);
  onStack.add(node);

  for (const next of edges.get(node) ?? []) {
    if (!indices.has(next)) {
      strongConnect(next);
      low.set(node, Math.min(low.get(node), low.get(next)));
    } else if (onStack.has(next)) {
      low.set(node, Math.min(low.get(node), indices.get(next)));
    }
  }

  if (low.get(node) === indices.get(node)) {
    const component = [];
    let current;
    do {
      current = stack.pop();
      onStack.delete(current);
      component.push(current);
    } while (current !== node);
    if (component.length > 1) sccs.push(component.sort());
  }
};

for (const module of modules) {
  if (!indices.has(module)) strongConnect(module);
}

const normalize = (list) => JSON.stringify([...list].sort());
const actual = sccs.map((c) => normalize(c)).sort();
const expected = EXPECTED_CYCLES.map((c) => normalize(c)).sort();

if (actual.join("|") !== expected.join("|")) {
  errors.push(
    `模块运行期环发生变化：\n  期望 ${expected.join("\n       ")}\n  实际 ${actual.join("\n       ")}`,
  );
}

if (errors.length > 0) {
  console.error("模块边界检查失败：");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `模块边界检查通过：${modules.size} 个模块，运行期环 ${sccs.length} 个（已登记白名单）。`,
);
