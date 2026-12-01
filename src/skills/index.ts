/**
 * skills 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { loadSkillsMulti, resolveSkillContent } from "./loader.js";
export type { SkillMeta } from "./loader.js";
