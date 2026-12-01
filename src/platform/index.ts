/** platform 模块的公共出口；仅重导出本模块实现。 */

export { isRemoteSession } from "./detect.js";
export { binaryAsset, browser, clipboard, osCapabilities, shell, systemProxy } from "./providers.js";
export { applySystemProxyToEnv } from "./system-proxy/apply-to-env.js";
export type { BinaryAssetProvider, BrowserProvider, ClipboardImage, ClipboardImageMediaType, ClipboardProvider, OsCapabilities, PlatformProviders, ShellKind, ShellProvider, ShellSpawnRequest, SystemProxyConfig, SystemProxyProvider } from "./types.js";
