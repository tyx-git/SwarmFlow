/**
 * prompts 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { assembleFullSystemPrompt, formatSkillsListing, globalMemoryPath, readMemoryFiles, truncateUtf8 } from "./assembler.js";
export type { SkillListingEntry } from "./assembler.js";
export { assembleSystemPrompt, getPromptLayers, loadTemplate, validateTemplate } from "./templates.js";
export type { PromptRecipe } from "./templates.js";
