/**
 * tasks 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { normalizeTaskStatusInput } from "./normalize.js";
export { childRestartState, decideChildResume, describeResumeReason } from "./reconcile.js";
export type { ChildOutcome, ResumeReason, TerminationCause } from "./reconcile.js";
export { readResumeHint } from "./resume.js";
export { formatTaskSnapshot } from "./snapshot.js";
export { TaskStore, taskStorePath } from "./store.js";
export type { Task, TaskResumeHint, TaskUpdateFields } from "./types.js";
