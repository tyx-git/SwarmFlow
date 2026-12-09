// 生成 release/sf.exe：esbuild 打成单文件 CJS，再用 Node 26 的 --build-sea 嵌入 node 二进制。
// 注意：这里直接调用 esbuild 原生 CLI（不经过 JS API 的子进程管道），受限沙箱下也能跑。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ResEdit from 'resedit';
import { deriveVersion, readCommitCount } from './version.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// 实际版本 = X.Y.<提交数>：package.json 只提供 major.minor，补丁位由 git 历史决定。
// 非 git 环境（如源码压缩包）读不到提交数时回退到 package.json 的版本。
let version = pkg.version;
try {
  version = deriveVersion(pkg.version, readCommitCount());
} catch (error) {
  console.warn(`读不到 git 提交数，回退到 package.json 的版本 ${pkg.version}：${error.message}`);
}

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
const icoPath = join(root, 'icons', 'sf.ico');

// exe 里的 PE 资源类型（Windows IMAGE_RESOURCE 常量）
const RT_ICON = 3;
const RT_GROUP_ICON = 14;
const RT_RCDATA = 10;
const RT_VERSION = 16;
const ICON_GROUP_ID = 1;
const ICON_LANG = 1033; // en-US，与 node.exe 自带的图标组一致
const SEA_BLOB_ID = 'NODE_SEA_BLOB'; // Node 26 的 --build-sea 存放 SEA 数据的资源名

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
    `--define:__VERSION__=${JSON.stringify(version)}`,
    `--outfile=${bundlePath}`,
  ],
  { stdio: 'inherit' },
);

writeFileSync(
  configPath,
  `${JSON.stringify({ main: bundlePath, output: exePath, disableExperimentalSEAWarning: true }, null, 2)}\n`,
);

execFileSync(process.execPath, [`--build-sea=${configPath}`], { stdio: 'inherit' });

// 顺序要求：--build-sea 产出 exe → 改资源（图标 + 版本号）→ 冒烟。签名必须排在最后，
// 因为 embedIcon 会重建资源树，对已签名的 exe 改资源会让签名直接失效。
//
// 怎么签名（暂未接入，仅留说明）：
// 1. 需要代码签名证书：OV 或 EV 均可，形式为 .pfx 文件或已导入本机证书库；
//    没有证书只能出未签名 exe，用户首次运行会看到 SmartScreen「未知发布者」提示。
// 2. 用 Windows SDK 自带的 signtool，带时间戳（否则证书过期后签名即失效）：
//    signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /a release\sf.exe
//    .pfx 方式换成 /f cert.pfx /p <密码>；EV 证书一般用 /sha1 <证书指纹> 从证书库挑选。
// 3. 签名是构建之后的一步：npm run build 跑完再签名，别插在 embedIcon 之前。
//    resedit 也能在进程内签名（generateExecutableWithSign + 自己实现私钥签名），
//    但比调 signtool 麻烦，等真需要刷证书时再说。
embedIcon(exePath, icoPath);
assertExecutableRuns(exePath);

const mb = (statSync(exePath).size / 1024 / 1024).toFixed(1);
console.log(`sf.exe -> ${exePath} (${mb} MB)`);

// 把 icons/sf.ico 写进 exe 的 PE 资源（RT_GROUP_ICON / RT_ICON），并把文件属性里的版本号
// 对齐到构建期派生的 version（与 CLI 的 -V 同源，都来自 __VERSION__）。
// SEA 的配置项里没有图标和版本号，只能在 --build-sea 产出 exe 之后改资源；
// 而 SEA 数据本身也是一条 RCDATA 资源，所以改完都校验「其余资源字节级不变」——
// 一旦 Node 换了存法，这里必须构建期失败，不能产出「能构建、一启动就崩」的 exe。
function embedIcon(exePath, icoPath) {
  if (process.platform !== 'win32') {
    console.warn('图标是 Windows PE 资源，非 win32 平台跳过 embedIcon');
    return;
  }

  // pe-library 的资源条目二进制既可能是 ArrayBuffer 也可能是 ArrayBufferView
  const asBuffer = (bin) =>
    bin instanceof ArrayBuffer ? Buffer.from(bin) : Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength);

  const icoBuf = readFileSync(icoPath);
  const ico = ResEdit.Data.IconFile.from(icoBuf);
  const frames = ico.icons.map((icon) => asBuffer(icon.data.isIcon() ? icon.data.generate() : icon.data.bin));

  // 未签名的 PE 不加 ignoreCert 会被 pe-library 拒绝解析；代价是尾部那段失效的旧证书块
  // （node.exe 残留的 15,688 字节）被丢弃。Certificate 目录本来就是 0，对运行无影响；
  // 将来若给 exe 签名，签名必须排在 embedIcon 之后。
  const original = readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(original, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const seaBlobs = res.entries.filter((entry) => entry.type === RT_RCDATA && entry.id === SEA_BLOB_ID);
  if (seaBlobs.length !== 1) {
    throw new Error(
      `exe 里应恰好有 1 条 ${SEA_BLOB_ID} 资源，实际 ${seaBlobs.length} 条：` +
        `Node ${process.versions.node} 的 --build-sea 可能不再把 SEA 数据存成 PE 资源，` +
        '此时重建资源树会丢掉 SEA blob',
    );
  }
  // 图标之外的资源（SEA blob、manifest…）必须原样搬运；版本信息下面单独改写，不参与对比
  const keptBefore = new Map(
    res.entries
      .filter((entry) => entry.type !== RT_ICON && entry.type !== RT_GROUP_ICON && entry.type !== RT_VERSION)
      .map((entry) => [`${entry.type}/${entry.id}/${entry.lang}`, asBuffer(entry.bin)]),
  );

  // replaceIconsForResource 只在已存在同 id/lang 的图标组时替换，否则追加：
  // 不先清掉 Node 自带图标，exe 里会同时存在两组图标，Windows 取第一组（旧图标）。
  // 只删 RT_ICON/RT_GROUP_ICON，NODE_SEA_BLOB、version、manifest 等资源一律不动。
  for (const entry of res.entries.filter((e) => e.type === RT_ICON || e.type === RT_GROUP_ICON)) {
    res.removeResourceEntry(entry.type, entry.id, entry.lang);
  }

  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    ICON_GROUP_ID,
    ICON_LANG,
    ico.icons.map((icon) => icon.data),
  );

  // 文件属性里的版本号来自 RT_VERSION，node.exe 自带的是它自己的 26.10.0。
  // 这里改成和 CLI 的 -V 同源的构建期版本（X.Y.<提交数>），
  // 避免「属性面板写 26.10.0、命令行输出 0.4.0」两处打架。
  // VS_FIXEDFILEINFO 是 4 段 16 位整数，三段的 X.Y.Z 会补成 4 段显示（如 0.4.45.0）。
  const versionText = version
    .split('.')
    .map((token) => Math.min(Math.max(Math.floor(Number(token)) || 0, 0), 65535))
    .concat(0, 0, 0)
    .slice(0, 4)
    .join('.');
  const versions = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (versions.length !== 1) {
    throw new Error(`exe 里应恰好有 1 条版本信息资源（RT_VERSION），实际 ${versions.length} 条`);
  }
  versions[0].setFileVersion(versionText);
  versions[0].setProductVersion(versionText);
  versions[0].outputToResourceEntries(res.entries);

  res.outputResource(exe);

  // 落盘前先在内存里把最终字节重新解析一遍：写坏了也不会毁掉上一份 release/sf.exe。
  const output = Buffer.from(exe.generate());
  const patchedRes = ResEdit.NtExecutableResource.from(ResEdit.NtExecutable.from(output, { ignoreCert: true }));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(patchedRes.entries);
  if (groups.length !== 1 || groups[0].id !== ICON_GROUP_ID || groups[0].lang !== ICON_LANG) {
    const detail = groups.map((group) => `id=${group.id}/lang=${group.lang}`).join(', ') || '无图标组';
    throw new Error(`图标组异常：期望 1 个 id=${ICON_GROUP_ID}/lang=${ICON_LANG} 的组，实际 ${detail}`);
  }
  if (groups[0].icons.length !== frames.length) {
    throw new Error(`图标组内帧数异常：期望 ${frames.length}，实际 ${groups[0].icons.length}`);
  }

  // 图标组靠 iconID 引用 RT_ICON，逐帧比对字节，确认写进 exe 的正是这份 ico
  const iconEntries = new Map(patchedRes.entries.filter((e) => e.type === RT_ICON).map((entry) => [entry.id, entry]));
  for (const [index, groupIcon] of groups[0].icons.entries()) {
    const entry = iconEntries.get(groupIcon.iconID);
    if (!entry) throw new Error(`图标组引用的 RT_ICON ${groupIcon.iconID} 不存在`);
    const bytes = asBuffer(entry.bin);
    if (!bytes.equals(frames[index])) {
      throw new Error(
        `RT_ICON ${groupIcon.iconID} 与 ${icoPath} 第 ${index + 1} 帧不一致（${bytes.length} vs ${frames[index].length} 字节）`,
      );
    }
  }

  // 版本号：VS_FIXEDFILEINFO（资源管理器里显示的「文件版本」）与字符串表都要对上
  const patchedVersions = ResEdit.Resource.VersionInfo.fromEntries(patchedRes.entries);
  if (patchedVersions.length !== 1) {
    throw new Error(`改资源后版本信息条目数异常：${patchedVersions.length} 条`);
  }
  const [versionTranslation] = patchedVersions[0].getAllLanguagesForStringValues();
  const versionValues = patchedVersions[0].getStringValues(versionTranslation);
  const [versionMajor, versionMinor, versionMicro, versionRevision] = versionText.split('.').map(Number);
  if (
    versionValues.FileVersion !== versionText ||
    versionValues.ProductVersion !== versionText ||
    patchedVersions[0].fixedInfo.fileVersionMS !== ((versionMajor << 16) | versionMinor) ||
    patchedVersions[0].fixedInfo.fileVersionLS !== ((versionMicro << 16) | versionRevision) ||
    patchedVersions[0].fixedInfo.productVersionMS !== ((versionMajor << 16) | versionMinor) ||
    patchedVersions[0].fixedInfo.productVersionLS !== ((versionMicro << 16) | versionRevision)
  ) {
    throw new Error(
      `版本信息异常：期望 FileVersion/ProductVersion 均为 ${versionText}，` +
        `实际 ${versionValues.FileVersion}/${versionValues.ProductVersion}`,
    );
  }

  const keptAfter = new Map(
    patchedRes.entries
      .filter((entry) => entry.type !== RT_ICON && entry.type !== RT_GROUP_ICON && entry.type !== RT_VERSION)
      .map((entry) => [`${entry.type}/${entry.id}/${entry.lang}`, asBuffer(entry.bin)]),
  );
  for (const [key, before] of keptBefore) {
    const after = keptAfter.get(key);
    if (!after) throw new Error(`资源 ${key} 在改图标后丢失，产物会启动失败`);
    if (!after.equals(before)) throw new Error(`资源 ${key} 在改图标后被改写，产物会启动失败`);
  }
  for (const key of keptAfter.keys()) {
    if (!keptBefore.has(key)) throw new Error(`改图标后多出资源 ${key}，资源树已不符合预期`);
  }

  // 先写临时文件再改名，避免中途失败在 release/ 里留下半个 exe
  const tmpExePath = `${exePath}.new`;
  writeFileSync(tmpExePath, output);
  renameSync(tmpExePath, exePath);

  console.log(
    `icon: ${frames.length} 个尺寸（${icoBuf.length} 字节）已写入，exe ${output.length - original.length} 字节`,
  );
}

// 构建后冒烟：SEA blob 若被破坏，exe 会在启动阶段失败。
// 跑一次 -V 用最便宜的方式验证「Node 加载 SEA 数据 -> CLI 启动」整条链路。
// stdio 必须 inherit：受限沙箱里用管道重定向子进程输出会 EPERM。
function assertExecutableRuns(exePath) {
  execFileSync(exePath, ['-V'], { stdio: 'inherit' });
  console.log(`smoke: ${exePath} -V 正常退出（期望 ${version}）`);
}
