/**
 * browser-preview 模块的公共出口。
 *
 * - `launchDesignHelper()` — 打开基于浏览器的设计助手（beta）
 * - `stopServer()` — 关闭正在运行的服务器
 */

export { launchDesignHelper, type DesignHelperOptions } from "./design-helper.js";
export { stopServer } from "./server.js";
