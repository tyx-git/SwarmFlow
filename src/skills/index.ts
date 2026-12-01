/** skills 模块的公共出口；仅重导出本模块实现。 */

export { ensureBuiltinSkills, loadSkills, loadSkillsMulti, resolveSkillContent } from "./loader.js";
export type { SkillMeta } from "./loader.js";
