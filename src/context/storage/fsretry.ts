// 文件系统瞬态错误的退避重试骨架。
// 写临时文件、追加日志、建/删锁目录只有「怎么失败、失败了怎么办」不同；
// 哪些错误值得重试、退避多久、没有错误对象时怎么兜底，应当只有一份实现。
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOENT", "ENOTDIR"]);
const RETRY_ATTEMPTS = 6;
const RETRY_BASE_MS = 50;
const RETRY_MAX_MS = 1_600;

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && TRANSIENT_FS_CODES.has(code);
}

function backoffMs(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function retryTransient<T>(
  describe: string,
  attempt: (index: number) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let index = 0; index < RETRY_ATTEMPTS; index += 1) {
    try {
      return await attempt(index);
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || index === RETRY_ATTEMPTS - 1) break;
      await sleep(backoffMs(index));
    }
  }
  throw lastError ?? new Error(`${describe} failed without an error`);
}
