// 日志条目的类型定义：日志是上下文子系统的唯一真源，条目一旦追加不再改写（补丁只改布尔位）。
import type { ThinkingArtifact } from "../../providers/thinking/types.js";
import type { ToolContentBlock } from "../../tools/share/types.js";
import type { DataCode } from "../../error/base.js";

export type EntryId = string; // "<prefix>-<NNN>"
export type MsgRef = string; // "mNNNNN"
export type ContextId = string; // "§xxxx§"

export type EntryType =
  | "system_prompt" | "work_start" | "work_end" | "input_received"
  | "turn_start" | "turn_end" | "user_message" | "agent_result"
  | "assistant_text" | "reasoning" | "tool_call" | "tool_result"
  | "ask_request" | "ask_resolution" | "no_reply"
  | "compact_marker" | "compact_context" | "summary" | "interruption_marker"
  | "sub_agent_start" | "sub_agent_tool_call" | "sub_agent_end"
  | "status" | "error" | "token_update";

export type InputKind = "user" | "system" | "peer" | "compact";
export type TurnKind = "user" | "summarize" | "compact";
export type DisplayKind = "user" | "assistant" | "tool" | "status" | "error";

export interface EntryContentMap {
  system_prompt: { text: string };
  work_start: { workId: string };
  work_end: { workId: string; status: "completed" | "interrupted" | "error"; elapsedMs?: number };
  input_received: { text: string; inputKind: InputKind };
  turn_start: { turnKind: TurnKind };
  turn_end: { status: "completed" | "interrupted" | "error"; elapsedMs?: number };
  user_message: { text: string };
  agent_result: { text: string; agentId?: string };
  assistant_text: { text: string };
  reasoning: { text: string; artifact?: ThinkingArtifact; encrypted?: string };
  tool_call: {
    id: string;
    name: string;
    arguments: unknown;
    rawArguments?: string;
    parseError?: string;
  };
  tool_result: {
    toolCallId: string;
    toolName: string;
    content: string;
    isError?: boolean;
    toolSummary?: string;
    contentBlocks?: ToolContentBlock[];
  };
  ask_request: { question: string; options?: string[] };
  ask_resolution: { answer: string };
  no_reply: { reason?: string };
  compact_marker: { markerType: "plan_advance" | "auto_compact" | "context_reset" };
  compact_context: { text: string };
  summary: {
    text: string;
    coveredEntryIds: string[];
    coveredRefs: string[];
    summaryDepth: number;
  };
  interruption_marker: { reason: string };
  sub_agent_start: { agentId: string; task: string };
  sub_agent_tool_call: { agentId: string; toolCallId: string; toolName: string };
  sub_agent_end: { agentId: string; status: "completed" | "failed" | "killed" };
  status: { level: "info" | "warn" | "error"; message: string };
  error: { code: DataCode; message: string; cause?: unknown };
  token_update: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    contextTokens?: number;
    source: "usage" | "estimate";
  };
}

export type EntryContent<T extends EntryType> = EntryContentMap[T];

export type EntryMeta = Record<string, unknown>;

export interface LogEntry<T extends EntryType = EntryType> {
  id: EntryId;
  type: T;
  timestamp: number;
  turnIndex: number;
  roundIndex?: number;
  apiRole: "system" | "user" | "assistant" | "tool" | null;
  content: EntryContent<T>;
  meta: EntryMeta;
  tuiVisible: boolean;
  displayKind: DisplayKind | null;
  display: string;
  archived?: boolean;
  discarded?: boolean;
}

// append 时 id/timestamp 可省略：由 ContextLog 分配/补全。
export type NewLogEntry<T extends EntryType = EntryType> =
  Omit<LogEntry<T>, "id" | "timestamp"> & { id?: EntryId; timestamp?: number };
