// log → InternalMessage[] 的语义投影。纯函数：同一份日志 + 同一份 options 必须得到相同结果（I-10）。
// provider 专有字段（cache_control/encrypted_content 等）由 adapter 决定，不在本层出现。
import { contextError } from "../error.js";
import type { EntryContent, LogEntry } from "../entry/types.js";
import { defaultTokenEstimator, type TokenEstimator } from "../token.js";
import { buildActiveContextView } from "../window.js";
import { mergeConsecutiveSameRole } from "./merge.js";

export type InternalMessage = Record<string, unknown>;

export interface ApiProjectionOptions {
  // 当前 turn 的系统提示快照；缺省时用日志里的 system_prompt 条目。
  systemPrompt?: string;
  // 把 image_ref 解析成 base64；失败时由 adapter 丢弃该块并追加 [image omitted]。
  resolveImageRef?: (refPath: string) => { data: string; media_type: string } | null;
  // 把密封 reasoning 引用还原为原始状态；Phase 1 未接线，保留签名。
  resolveReasoningState?: (value: unknown) => unknown | null;
  requiresAlternatingRoles?: boolean;
  enforceToolCallProtocol?: boolean;
  // 每轮变化的动态上下文；不写日志，必须排在缓存断点之后。
  ephemeralTail?: string;
  estimator?: TokenEstimator;
}

export interface ProjectionResult {
  messages: InternalMessage[];
  stablePrefixEnd: number;
  estimatedTokens: number;
}

function textOf(entry: LogEntry): string {
  const content = entry.content as Record<string, unknown> | null;
  if (!content) return "";
  return typeof content["text"] === "string" ? content["text"] : "";
}

interface RoundGroup {
  entries: LogEntry[];
}

export function projectToApiMessages(
  entries: readonly LogEntry[],
  options: ApiProjectionOptions = {},
): ProjectionResult {
  const messages: InternalMessage[] = [];

  const systemEntry = [...entries].reverse().find((entry) => entry.type === "system_prompt" && !entry.discarded);
  const systemText = options.systemPrompt ?? (systemEntry ? textOf(systemEntry) : "");
  if (systemText) {
    messages.push({ role: "system", content: systemText });
  }

  const view = buildActiveContextView(entries);
  const windowEntries = entries.slice(view.startIndex);
  const includedSummaryIds = new Set(view.summaries.map((summary) => summary.id));

  // 可见性只有 buildActiveContextView 一份定义（I-13）：投影不再自己重算
  // 「归档但正文未清」是否可投影。summary 保留在原位置只是为了保持
  // 轮次聚合的边界语义，内容仍由上面的 summaries 统一插入。
  const visibleIds = new Set(view.visible.map((entry) => entry.id));
  const items = windowEntries.filter((entry) => {
    if (entry.type === "system_prompt") return false;
    if (entry.type === "summary") return includedSummaryIds.has(entry.id);
    return visibleIds.has(entry.id);
  });

  // compact_context 固定排在 summaries 之前（C-3）。
  const compactContext = [...items].reverse().find((entry) => entry.type === "compact_context");
  if (compactContext) {
    messages.push({ role: "assistant", content: textOf(compactContext) });
  }
  for (const summary of view.summaries) {
    messages.push({ role: "assistant", content: textOf(summary), _summary: true });
  }

  const roundGroups = new Map<string, RoundGroup>();
  const groupOrder: string[] = [];
  const standalone: LogEntry[] = [];

  // 按 (turnIndex, roundIndex) 聚合 assistant 轮次；其余条目保持日志顺序。
  let index = 0;
  while (index < items.length) {
    const entry = items[index];
    if (
      entry.apiRole === "assistant" &&
      entry.roundIndex !== undefined &&
      entry.type !== "summary" &&
      entry.type !== "compact_context"
    ) {
      const key = `${entry.turnIndex}:${entry.roundIndex}`;
      let group = roundGroups.get(key);
      if (!group) {
        group = { entries: [] };
        roundGroups.set(key, group);
        groupOrder.push(key);
      }
      while (index < items.length) {
        const candidate = items[index];
        if (candidate.type === "summary" || candidate.type === "compact_context") break;
        if (candidate.turnIndex !== entry.turnIndex || candidate.roundIndex !== entry.roundIndex) break;
        if (!(candidate.apiRole === "assistant" || candidate.apiRole === "tool" || candidate.type === "no_reply")) break;
        group.entries.push(candidate);
        index += 1;
      }
      continue;
    }
    standalone.push(entry);
    index += 1;
  }

  const hasApiAfter = (fromIndex: number): boolean => {
    for (let i = fromIndex; i < items.length; i += 1) {
      const role = items[i].apiRole;
      if (role === "user" || role === "assistant") return true;
    }
    return false;
  };

  // 先在整条可见流里收集将被投影的 callId：轮次分组与单独条目共用这一份集合，
  // 否则「结果单独出现」的路径会绕过工具协议校验。
  const projectedCallIds = new Set<string>();
  for (const entry of items) {
    if (entry.type !== "tool_call") continue;
    const content = entry.content as EntryContent<"tool_call">;
    projectedCallIds.add(content.id);
  }

  // 先按发生顺序输出独立条目（user/agent_result/tool_result 等），再按轮次插入 assistant 组。
  // 简化实现：两趟——先确定每组的锚点条目位置，按 items 顺序遍历时输出。
  const emittedGroups = new Set<string>();
  for (let cursor = 0; cursor < items.length; ) {
    const entry = items[cursor];
    if (entry.type === "summary" || entry.type === "compact_context" || entry.type === "system_prompt") {
      cursor += 1;
      continue;
    }
    if (entry.apiRole === "assistant" && entry.roundIndex !== undefined) {
      const key = `${entry.turnIndex}:${entry.roundIndex}`;
      if (!emittedGroups.has(key)) {
        emittedGroups.add(key);
        const group = roundGroups.get(key);
        if (group) {
          emitRoundGroup(group, messages, options, !hasApiAfter(cursor));
        }
      }
      // 跳过该组覆盖的条目。
      while (cursor < items.length) {
        const candidate = items[cursor];
        if (candidate.turnIndex !== entry.turnIndex || candidate.roundIndex !== entry.roundIndex) break;
        if (candidate.type === "summary" || candidate.type === "compact_context") break;
        cursor += 1;
      }
      continue;
    }
    if (entry.type === "user_message" || entry.type === "agent_result") {
      const message: InternalMessage = { role: "user", content: textOf(entry) };
      const contextId = entry.meta?.["contextId"];
      if (typeof contextId === "string") message["_context_id"] = contextId;
      messages.push(message);
      cursor += 1;
      continue;
    }
    if (entry.type === "tool_result") {
      const result = entry as LogEntry<"tool_result">;
      // 结果单独出现（它的 assistant 轮次已被折叠）时也走同一套协议校验：
      // 丢掉的 call 不会因为「不在同一个组里」而变得合法。
      if (!projectedCallIds.has(result.content.toolCallId) && options.enforceToolCallProtocol) {
        throw contextError(
          "E_CONTEXT_PROJECTION_INVALID",
          `tool_result ${result.content.toolCallId} (${result.content.toolName}) has no matching tool_call`,
        );
      }
      messages.push(toolResultMessage(result));
      cursor += 1;
      continue;
    }
    if (entry.apiRole === "assistant") {
      const text = textOf(entry);
      if (text) messages.push({ role: "assistant", content: text });
    }
    cursor += 1;
  }

  const normalized = options.requiresAlternatingRoles ? mergeConsecutiveSameRole(messages) : messages;
  let stablePrefixEnd = -1;
  for (let i = 0; i < normalized.length; i += 1) {
    const role = normalized[i]["role"];
    if (role === "user" || role === "tool_result") stablePrefixEnd = i;
  }

  if (options.ephemeralTail) {
    normalized.push({ role: "user", content: options.ephemeralTail, _ephemeral_tail: true });
  }

  const estimator = options.estimator ?? defaultTokenEstimator;
  return {
    messages: normalized,
    stablePrefixEnd,
    estimatedTokens: estimator.estimateMessages(normalized),
  };
}

function toolResultMessage(entry: LogEntry<"tool_result">): InternalMessage {
  const content = entry.content;
  const message: InternalMessage = {
    role: "tool_result",
    tool_call_id: content.toolCallId,
    tool_name: content.toolName,
    content: content.content,
  };
  if (content.isError) message["is_error"] = true;
  if (content.toolSummary) message["tool_summary"] = content.toolSummary;
  if (content.contentBlocks) message["_contentBlocks"] = content.contentBlocks;
  const contextId = entry.meta?.["contextId"];
  if (typeof contextId === "string") message["_context_id"] = contextId;
  return message;
}

function emitRoundGroup(
  group: RoundGroup,
  messages: InternalMessage[],
  options: ApiProjectionOptions,
  allowIncompleteTail: boolean,
): void {
  const thinking: string[] = [];
  const text: string[] = [];
  const calls: Array<{ id: string; name: string; arguments: unknown }> = [];
  const results: LogEntry<"tool_result">[] = [];

  for (const entry of group.entries) {
    if (entry.type === "reasoning") {
      const content = entry.content as EntryContent<"reasoning">;
      const reasoning = content.text || (typeof content.encrypted === "string" ? content.encrypted : "");
      if (reasoning) thinking.push(reasoning);
      continue;
    }
    if (entry.type === "assistant_text") {
      const chunk = textOf(entry);
      if (chunk) text.push(chunk);
      continue;
    }
    if (entry.type === "tool_call") {
      const content = entry.content as EntryContent<"tool_call">;
      calls.push({
        id: content.id,
        name: content.name,
        arguments: content.arguments,
      });
      continue;
    }
    if (entry.type === "tool_result") {
      results.push(entry as LogEntry<"tool_result">);
      continue;
    }
    // no_reply 等：忽略正文。
  }

  const assistant: InternalMessage = {
    role: "assistant",
    content: text.join("\n\n"),
  };
  if (thinking.length > 0) assistant["thinking"] = thinking.join("\n\n");
  if (calls.length > 0) assistant["tool_calls"] = calls;
  messages.push(assistant);

  const resultById = new Map(results.map((entry) => [entry.content.toolCallId, entry]));
  for (const call of calls) {
    const result = resultById.get(call.id);
    if (!result) {
      if (!allowIncompleteTail && options.enforceToolCallProtocol) {
        throw contextError(
          "E_CONTEXT_PROJECTION_INVALID",
          `Tool call ${call.id} (${call.name}) has no matching tool_result`,
        );
      }
      messages.push({
        role: "tool_result",
        tool_call_id: call.id,
        tool_name: call.name,
        content: "",
      });
      continue;
    }
    messages.push(toolResultMessage(result));
  }

  // 没有对应 tool_call 的孤立 tool_result：按日志顺序补在末尾。
  // 这类结果没有「结果还没到」的合法解释（call 早就发过），所以严格模式下必须报错而不是静默补齐：
  // 折叠切点曾把 call 留在已折叠侧、result 留在窗口里，正是靠这条断言暴露的。
  const callIds = new Set(calls.map((call) => call.id));
  for (const result of results) {
    if (callIds.has(result.content.toolCallId)) continue;
    if (options.enforceToolCallProtocol) {
      throw contextError(
        "E_CONTEXT_PROJECTION_INVALID",
        `tool_result ${result.content.toolCallId} (${result.content.toolName}) has no matching tool_call`,
      );
    }
    messages.push(toolResultMessage(result));
  }
}
