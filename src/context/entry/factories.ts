// 各类型日志条目的工厂：只负责形状与默认值，不写日志、不分配 id。
import type { ThinkingArtifact } from "../../providers/thinking/types.js";
import type { ToolContentBlock } from "../../tools/share/types.js";
import type { DataCode } from "../../error/base.js";
import type {
  ContextId,
  EntryContent,
  EntryType,
  LogEntry,
  MsgRef,
  TurnKind,
} from "./types.js";

function baseEntry<T extends EntryType>(
  id: string,
  type: T,
  turnIndex: number,
  partial: Partial<LogEntry<T>>,
): LogEntry<T> {
  return {
    id,
    type,
    timestamp: Date.now(),
    turnIndex,
    apiRole: null,
    content: null as unknown as EntryContent<T>,
    meta: {},
    tuiVisible: false,
    displayKind: null,
    display: "",
    ...partial,
  };
}

export function createSystemPrompt(id: string, text: string): LogEntry<"system_prompt"> {
  return baseEntry(id, "system_prompt", 0, {
    apiRole: "system",
    content: { text },
  });
}

export function createUserMessage(
  id: string,
  turnIndex: number,
  text: string,
  opts?: { contextId?: ContextId; msgRef?: MsgRef; tuiVisible?: boolean },
): LogEntry<"user_message"> {
  const meta: Record<string, unknown> = {};
  if (opts?.contextId) meta["contextId"] = opts.contextId;
  if (opts?.msgRef) meta["msgRef"] = opts.msgRef;
  return baseEntry(id, "user_message", turnIndex, {
    apiRole: "user",
    content: { text },
    meta,
    tuiVisible: opts?.tuiVisible ?? true,
    displayKind: "user",
    display: text,
  });
}

export function createAssistantText(
  id: string,
  turnIndex: number,
  roundIndex: number,
  text: string,
): LogEntry<"assistant_text"> {
  return baseEntry(id, "assistant_text", turnIndex, {
    roundIndex,
    apiRole: "assistant",
    content: { text },
  });
}

export function createReasoning(
  id: string,
  turnIndex: number,
  roundIndex: number,
  text: string,
  artifact?: ThinkingArtifact,
): LogEntry<"reasoning"> {
  return baseEntry(id, "reasoning", turnIndex, {
    roundIndex,
    apiRole: "assistant",
    content: { text, artifact },
  });
}

export function createToolCall(
  id: string,
  turnIndex: number,
  roundIndex: number,
  call: {
    id: string;
    name: string;
    arguments: unknown;
    rawArguments?: string;
    parseError?: string;
  },
): LogEntry<"tool_call"> {
  return baseEntry(id, "tool_call", turnIndex, {
    roundIndex,
    apiRole: "assistant",
    content: call,
    meta: { toolCallId: call.id, toolName: call.name },
    tuiVisible: true,
    displayKind: "tool",
    display: call.name,
  });
}

export function createToolResult(
  id: string,
  turnIndex: number,
  roundIndex: number,
  result: {
    toolCallId: string;
    toolName: string;
    content: string;
    isError?: boolean;
    toolSummary?: string;
    contentBlocks?: ToolContentBlock[];
  },
): LogEntry<"tool_result"> {
  return baseEntry(id, "tool_result", turnIndex, {
    roundIndex,
    apiRole: "tool",
    content: result,
    meta: { toolCallId: result.toolCallId, toolName: result.toolName },
    tuiVisible: true,
    displayKind: "tool",
    display: result.toolName,
  });
}

export function createCompactMarker(
  id: string,
  turnIndex: number,
  markerType: "plan_advance" | "auto_compact" | "context_reset",
): LogEntry<"compact_marker"> {
  return baseEntry(id, "compact_marker", turnIndex, {
    content: { markerType },
  });
}

export function createCompactContext(
  id: string,
  turnIndex: number,
  checkpointId: string,
  text: string,
): LogEntry<"compact_context"> {
  return baseEntry(id, "compact_context", turnIndex, {
    apiRole: "assistant",
    content: { text },
    meta: { checkpointId },
  });
}

export function createSummary(
  id: string,
  turnIndex: number,
  checkpointId: string,
  text: string,
  coveredEntryIds: readonly string[],
  coveredRefs: readonly string[],
  summaryDepth: number,
  topic?: string,
): LogEntry<"summary"> {
  return baseEntry(id, "summary", turnIndex, {
    apiRole: "assistant",
    content: {
      text,
      coveredEntryIds: [...coveredEntryIds],
      coveredRefs: [...coveredRefs],
      summaryDepth,
    },
    meta: topic === undefined ? { checkpointId } : { checkpointId, topic },
  });
}

export function createTurnStart(
  id: string,
  turnIndex: number,
  turnKind: TurnKind = "user",
): LogEntry<"turn_start"> {
  return baseEntry(id, "turn_start", turnIndex, { content: { turnKind } });
}

export function createTokenUpdate(
  id: string,
  turnIndex: number,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    contextTokens?: number;
    source: "usage" | "estimate";
  },
): LogEntry<"token_update"> {
  return baseEntry(id, "token_update", turnIndex, { content: usage });
}

export function createStatus(
  id: string,
  turnIndex: number,
  level: "info" | "warn" | "error",
  message: string,
): LogEntry<"status"> {
  return baseEntry(id, "status", turnIndex, {
    content: { level, message },
    tuiVisible: true,
    displayKind: "status",
    display: message,
  });
}

export function createError(
  id: string,
  turnIndex: number,
  code: DataCode,
  message: string,
  cause?: unknown,
): LogEntry<"error"> {
  return baseEntry(id, "error", turnIndex, {
    content: { code, message, cause },
    displayKind: "error",
    display: message,
  });
}
