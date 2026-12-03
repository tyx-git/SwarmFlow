// 原子发布：先写同目录临时文件并 fsync，再 rename 覆盖目标。
// 不 fsync 的 rename 在掉电后可能留下「大小正确但内容全零」的文件；
// 临时文件每次尝试都用新名字，因为失败的清理在 Windows 上会留下
// delete-pending 的名字，复用会让剩余重试全部失败。
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { retryTransient } from "./fsretry.js";

// 清理与回滚失败不能掩盖原始错误。
export const ignoreAsyncError = (): void => {};

export async function writeAtomicDurable(filePath: string, payload: string): Promise<void> {
  const base = basename(filePath);
  await retryTransient(`write ${filePath}`, async (index) => {
    const tempPath = join(
      dirname(filePath),
      `.tmp-${base}-${process.pid}-${Date.now().toString(36)}-${index}`,
    );
    try {
      await mkdir(dirname(filePath), { recursive: true });
      const handle = await open(tempPath, "w");
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(ignoreAsyncError);
      throw error;
    }
  });
}
