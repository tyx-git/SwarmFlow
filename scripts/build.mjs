// 生成 release/sf.exe：esbuild 打成单文件 CJS，再用 Node 26 的 --build-sea 嵌入 node 二进制。
// 注意：这里直接调用 esbuild 原生 CLI（不经过 JS API 的子进程管道），受限沙箱下也能跑。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 26) {
  console.error(`--build-sea 需要 Node 26+，当前为 ${process.versions.node}`);
  process.exit(1);
}

const esbuildPkg = `@esbuild/${process.platform}-${process.arch}`;
const esbuildBin =
  process.platform === 'win32'
    ? join(root, 'node_modules', esbuildPkg, 'esbuild.exe')
    : join(root, 'node_modules', esbuildPkg, 'bin', 'esbuild');

const tmpDir = join(root, '.tmp', 'sea');
const bundlePath = join(tmpDir, 'cli.cjs');
const configPath = join(tmpDir, 'sea-config.json');
const exePath = join(root, 'release', 'sf.exe');

rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });
mkdirSync(dirname(exePath), { recursive: true });

execFileSync(
  esbuildBin,
  [
    join(root, 'src', 'cli.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--target=node22',
    // jsonc-parser 的 UMD 入口用动态 require 找 ./impl/*，SEA 里解析不到；优先取 ESM 入口
    '--main-fields=module,main',
    `--define:__VERSION__=${JSON.stringify(pkg.version)}`,
    `--outfile=${bundlePath}`,
  ],
  { stdio: 'inherit' },
);

writeFileSync(
  configPath,
  `${JSON.stringify({ main: bundlePath, output: exePath, disableExperimentalSEAWarning: true }, null, 2)}\n`,
);

execFileSync(process.execPath, [`--build-sea=${configPath}`], { stdio: 'inherit' });

const mb = (statSync(exePath).size / 1024 / 1024).toFixed(1);
console.log(`sf.exe -> ${exePath} (${mb} MB)`);
