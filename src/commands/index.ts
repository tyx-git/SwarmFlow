/**
 * commands 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { normalizeEndpointUrl, resolveUniqueProviderId, slugifyProviderId } from "./provider/endpoint.js";
export { CommandRegistry } from "./registry.js";
export type { CommandContext, CommandOption, SlashCommand } from "./types.js";
