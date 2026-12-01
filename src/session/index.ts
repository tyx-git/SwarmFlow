/**
 * session 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export type { AgentQuestionDecision, AskRequest, PendingAskUi } from "./ask.js";
export { extractAndSaveImages } from "./attachments.js";
export type { AttachmentContext } from "./attachments.js";
export type { SessionCapabilities } from "./capabilities.js";
export type { ModelPickerSessionView, ModelResolutionSession, SessionLike } from "./contract.js";
export { forkSessionDirectory } from "./fork.js";
export { ensureSwarmflowSessionDir, sessionDirName } from "./plan-artifact.js";
export { applySessionRestore, findSessionById, findSessionByName, formatSize, listSessionsForProject } from "./resume.js";
export { resolveRoleModel } from "./role-model-resolver.js";
export type { ResolvedRoleModel } from "./role-model-resolver.js";
export { Session } from "./session.js";
export type { InlineImageInput } from "./session.js";
export { AGENT_ROLE_IDS, AGENT_ROLE_LABELS, AgentRole, isAgentRoleId } from "./subagent-settings.js";
export type { SubagentRoleSettings, SubagentSettings } from "./subagent-settings.js";
export type { ChildSessionMetaRecord, ChildSessionPhase, DeliverMessageResult, MessageEnvelope } from "./tree-types.js";
