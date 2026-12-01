/** commands 模块的公共出口；仅重导出本模块实现。 */

export type { PromptChoice, PromptSecretRequest, PromptSelectRequest } from "./credential-flow.js";
export { resolveTypedCommandEcho } from "./echo.js";
export { registerSkillCommands } from "./ecosystem/skills.js";
export { resolveUniqueProviderId, slugifyProviderId } from "./provider/endpoint.js";
export { buildDefaultRegistry } from "./registration.js";
export { CommandRegistry, getLocalizedCommandDescription } from "./registry.js";
export type { CommandContext, CommandOption, ShowMessageFn, SlashCommand } from "./types.js";
