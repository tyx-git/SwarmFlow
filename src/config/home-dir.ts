/**
 * SwarmFlow 主目录路径工具。
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { HOME_DIR } from "../env.js";

export { HOME_DIR };

/** 获取 SwarmFlow 主目录路径（~/.swarmflow） */
export function getSwarmflowHomeDir(): string {
  return join(homedir(), HOME_DIR);
}
