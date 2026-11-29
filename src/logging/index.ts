// 诊断日志：把崩溃现场写成 JSONL，供事后排查。
//
// 默认关闭（diagnostics !== true 时级别为 silent）；开启后追加写入
// ~/.sf/diag.jsonl。用 pino 的同步 destination（不启 worker 线程），
// 保证 SEA 打包出的单文件程序也能落盘，且崩溃前不丢缓冲。

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import type { Logger } from "pino";
import { VERSION } from "../env.js";
import { getSwarmflowHomeDir } from "../settings/base.js";
import type { Settings } from "../settings/base.js";

const DIAG_FILE = "diag.jsonl";
const silent = pino({ level: "silent" });

let root: Logger = silent;
let sink: { flushSync?: () => unknown; end?: () => unknown } | undefined;

// 初始化诊断日志。homeDir 仅测试用，生产走 ~/.sf。
export function initLogging(settings: Settings, homeDir?: string): Logger {
  closeLogging();
  if (settings.diagnostics !== true) return root;

  const dir = homeDir ?? getSwarmflowHomeDir();
  let destination: ReturnType<typeof pino.destination>;
  try {
    mkdirSync(dir, { recursive: true });
    destination = pino.destination({ dest: join(dir, DIAG_FILE), sync: true, append: true });
  } catch (error) {
    // 日志目录不可写时降级为静默，不影响主流程
    console.error(`[logging] 无法初始化诊断日志 ${dir}: ${String(error)}`);
    return root;
  }

  root = pino(
    {
      level: "debug",
      base: { pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );
  sink = destination;
  root.debug(
    {
      version: VERSION,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cwd: process.cwd(),
      home: dir,
    },
    "startup",
  );
  return root;
}

// 取带作用域的子 logger；未初始化时写入静默根，不产生 I/O。
export function getLogger(scope: string): Logger {
  return root.child({ scope });
}

// 关闭文件句柄。同步写入已经落盘，这里只是善后，可在退出路径重复调用。
export function closeLogging(): void {
  if (!sink) return;
  try {
    sink.flushSync?.();
    sink.end?.();
  } catch {
    // 退出路径上不再制造新错误
  }
  sink = undefined;
  root = silent;
}

// 兜住进程级崩溃，把最后现场写进日志后再退出。
export function installProcessHandlers(): void {
  process.on("uncaughtException", (error) => {
    writeFatal({ err: error }, "uncaughtException");
    closeLogging();
    console.error(error);
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    writeFatal(reason instanceof Error ? { err: reason } : { reason }, "unhandledRejection");
    closeLogging();
    console.error(reason);
    process.exit(1);
  });

  process.on("exit", () => closeLogging());
}

function writeFatal(payload: Record<string, unknown>, message: string): void {
  try {
    getLogger("process").fatal(payload, message);
  } catch {
    // 日志自身失败时让下面的 console.error 兜底
  }
}
