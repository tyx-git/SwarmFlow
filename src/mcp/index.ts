/**
 * mcp 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { MCPClientManager } from "./manager.js";
export type { McpServerStatus } from "./manager.js";
export { ensureMcp, ensureMcpReady, ensureMcpReadyFromCommand, getMcpManager, queueToolAvailabilityNotice, reconnectMcpServer, reconnectMcpServerFromCommand, reloadMcp, reloadMcpFromCommand, snapshotMcpAvailability } from "./session.js";
export type { McpAvailabilitySnapshot, ToolAvailabilityNotice } from "./session.js";
