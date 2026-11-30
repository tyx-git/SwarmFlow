/**
 * SwarmFlow 主目录路径工具。
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { SWARMFLOW_DIR_NAME } from "../env.js";

export { SWARMFLOW_DIR_NAME as SWARMFLOW_HOME_DIR } from "../env.js";

/** 获取 SwarmFlow 主目录路径（~/.swarmflow） */
export function getSwarmflowHomeDir(): string {
  return join(homedir(), SWARMFLOW_DIR_NAME);
}
