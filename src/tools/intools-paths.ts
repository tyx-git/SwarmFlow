import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `src/tools` 目录本身（源码与 dist 布局都是同一层）。
 *
 * 原生工具（jq/rg）放在 `tools/intools` 下，各执行器不应再按自己的
 * 子目录推导路径，否则一旦移动文件层级就会失效。
 */
export const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** 随包分发的原生工具根目录。 */
export const INTOOLS_DIR = path.join(TOOLS_DIR, "intools");
