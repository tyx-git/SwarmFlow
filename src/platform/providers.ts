/** 进程启动时选择平台实现；所有调用方共享同一组实例。 */

import { selectShell } from "./shell/index.js";
import { selectClipboard } from "./clipboard/index.js";
import { selectBrowser } from "./browser/index.js";
import { selectBinaryAsset } from "./binary-asset/index.js";
import { selectOsCapabilities } from "./os-capabilities/index.js";
import { selectSystemProxy } from "./system-proxy/index.js";

export const shell = selectShell();
export const clipboard = selectClipboard();
export const browser = selectBrowser();
export const binaryAsset = selectBinaryAsset();
export const osCapabilities = selectOsCapabilities();
export const systemProxy = selectSystemProxy();

