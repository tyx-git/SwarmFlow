/** permissions 模块的公共出口；仅重导出本模块实现。 */

export { PermissionAdvisor } from "./advisor.js";
export { resolveCdContextParsed } from "./cd-context.js";
export { classifyTool, classifyToolAsync, initBashParser } from "./classify.js";
export { PermissionRuleStore } from "./rules.js";
export { PERMISSION_MODE_ORDER, effectiveMode } from "./types.js";
export type { AdvisorDecision, ApprovalOffer, ApprovalOfferType, ExternalPathRule, InvocationAssessment, PermissionClass, PermissionMode, PermissionRule, PermissionRuleFile, ToolPatternRule } from "./types.js";
