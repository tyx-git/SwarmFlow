import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 版本 = package.json 的 X.Y + 提交数。package.json 里的补丁位不参与构建，
// 这样「每个提交恰好对应一个补丁号」，版本成为历史的函数，提交时不需要改任何文件。
export const deriveVersion = (packageVersion, commitCount) => {
  const match = /^(\d+)\.(\d+)\./.exec(packageVersion);
  if (!match) throw new Error(`package.json 的 version 不是 X.Y.Z：${packageVersion}`);
  if (!Number.isInteger(commitCount) || commitCount < 1) throw new Error(`提交数无效：${commitCount}`);
  return `${match[1]}.${match[2]}.${commitCount}`;
};

// git 的输出重定向到文件而不是管道：build 约定在受限沙箱里也能跑，管道在受限沙箱里会 EPERM。
export const readCommitCount = () => {
  const tmpFile = path.join(root, ".tmp", `git-count-${process.pid}.txt`);
  mkdirSync(path.dirname(tmpFile), { recursive: true });
  const fd = openSync(tmpFile, "w");
  try {
    execFileSync("git", ["rev-list", "--count", "HEAD"], { stdio: ["ignore", fd, "ignore"] });
  } catch (error) {
    closeSync(fd);
    rmSync(tmpFile, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    const output = readFileSync(tmpFile, "utf8").trim();
    const count = Number(output);
    if (!Number.isInteger(count) || count < 1) throw new Error(`git 返回的提交数无效：${output}`);
    return count;
  } finally {
    rmSync(tmpFile, { force: true });
  }
};
