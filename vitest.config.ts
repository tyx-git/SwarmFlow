import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const ROOT = dirname(fileURLToPath(import.meta.url));

// 源码用 NodeNext，相对导入写成 `./x.js`，而实际文件是 `.ts`；
// Vite/Vitest 不会自动做这层映射，这里把存在的 `.ts/.tsx` 解析出来。
function resolveTypeScriptSource(): Plugin {
  return {
    name: "resolve-typescript-source",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer || !source.startsWith("./") || !source.endsWith(".js")) return null;
      const base = resolve(dirname(importer), source.slice(0, -3));
      if (existsSync(`${base}.ts`)) return `${base}.ts`;
      if (existsSync(`${base}.tsx`)) return `${base}.tsx`;
      return null;
    },
  };
}

export default defineConfig({
  plugins: [resolveTypeScriptSource()],
  test: {
    root: ROOT,
    // threads 池不额外派生带管道的子进程，环境受限时也能跑
    pool: "threads",
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", "external/**", ".tmp/**"],
  },
});
