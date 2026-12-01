/** prompts 模块的公共出口；仅重导出本模块实现。 */

export { assembleFullSystemPrompt, ensureGlobalMemoryFile, formatSkillsListing, globalMemoryPath, readMemoryFiles } from "./assembler.js";
export type { SkillListingEntry } from "./assembler.js";
export { assembleSystemPrompt, getPromptLayers, loadTemplate, loadTemplates, validateTemplate } from "./templates.js";
export type { PromptRecipe } from "./templates.js";
