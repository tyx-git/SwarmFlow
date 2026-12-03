// 紧急带的兜底缩减：摘要失败或来不及摘要时，最后一道 token 缩减手段。
// 语义对齐 billion-context 的 kernel/src/truncate-tools.ts：只在用量进入紧急带时
// 裁剪「超长 tool_result」的首尾，保留 pid/命令/结论附近的原文，中间打标记。
// 三条硬约束：裁剪后必须严格短于原文（否则等于用少量节省换更大的上下文）、
// 已在标记里的文本不再裁剪（幂等）、最近若干条消息一律不动（它们是当前 turn 的工作集）。
import type { InternalMessage } from "./api.js";

export const TRUNCATION_MARKER = "[truncated for context space]";

export interface TruncateOptions {
  // 小于这个 token 量的输出不值得裁：裁完省的还不够吃掉一个标记。
  minOutputTokens?: number;
  keepPrefixChars?: number;
  keepSuffixChars?: number;
  // 最近这么多条消息不参与裁剪（当前 turn 的工作集）。
  protectRecentMessages?: number;
}

export interface TruncateRequest extends TruncateOptions {
  // 当前用量与预算：用量没进紧急带就直接返回原消息。
  totalTokens: number;
  budget: number;
  emergencyPct: number;
  countText: (text: string) => number;
}

export interface TruncateResult {
  messages: InternalMessage[];
  truncatedCount: number;
  savedTokens: number;
}

const DEFAULTS = {
  minOutputTokens: 1_000,
  keepPrefixChars: 2_000,
  keepSuffixChars: 2_000,
  protectRecentMessages: 3,
};

// 裁剪落在代理对中间会产生孤立代理；JSON.stringify 会转义成 \ud800 这类孤立转义，
// 严格的 UTF-8 网关直接抛 UnicodeEncodeError 且这条会话永久不可用（billion-context#816）。
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clampPrefix(text: string, maxUnits: number): string {
  const cut = Math.min(Math.max(maxUnits, 0), text.length);
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1))) return text.slice(0, cut - 1);
  return text.slice(0, cut);
}

function clampWindow(text: string, start: number, end: number): string {
  let from = Math.min(Math.max(start, 0), text.length);
  let to = Math.min(Math.max(end, 0), text.length);
  if (from > 0 && isLowSurrogate(text.charCodeAt(from))) from += 1;
  if (to > from && isHighSurrogate(text.charCodeAt(to - 1))) to -= 1;
  return text.slice(from, to);
}

interface Candidate {
  index: number;
  content: string;
  tokens: number;
}

export function truncateLargeToolOutputs(
  messages: readonly InternalMessage[],
  request: TruncateRequest,
): TruncateResult {
  const untouched: TruncateResult = { messages: [...messages], truncatedCount: 0, savedTokens: 0 };
  const { budget, totalTokens, emergencyPct, countText } = request;
  if (budget <= 0 || totalTokens < emergencyPct * budget) return untouched;

  const minOutputTokens = request.minOutputTokens ?? DEFAULTS.minOutputTokens;
  const keepPrefixChars = request.keepPrefixChars ?? DEFAULTS.keepPrefixChars;
  const keepSuffixChars = request.keepSuffixChars ?? DEFAULTS.keepSuffixChars;
  const protectRecentMessages = request.protectRecentMessages ?? DEFAULTS.protectRecentMessages;

  const boundary = Math.max(0, messages.length - protectRecentMessages);
  const candidates: Candidate[] = [];
  for (let index = 0; index < boundary; index += 1) {
    const message = messages[index];
    if (message === undefined || message["role"] !== "tool_result") continue;
    const content = message["content"];
    if (typeof content !== "string" || content.length === 0) continue;
    if (content.includes(TRUNCATION_MARKER)) continue;
    const tokens = countText(content);
    if (tokens < minOutputTokens) continue;
    candidates.push({ index, content, tokens });
  }
  if (candidates.length === 0) return untouched;
  candidates.sort((left, right) => right.tokens - left.tokens);

  const targetTokens = emergencyPct * budget * 0.9;
  const replacements = new Map<number, string>();
  let remaining = totalTokens;
  let savedTokens = 0;

  for (const candidate of candidates) {
    if (remaining <= targetTokens) break;
    const marker = `\n\n...${TRUNCATION_MARKER} — original ~${candidate.tokens} tokens]...\n\n`;
    // 标记本身要占位置，先扣掉它再决定能留多少；留得太少等于把正文换成标记。
    const maxKeep = candidate.content.length - marker.length - 4;
    if (maxKeep < 64) continue;
    const keep = Math.min(keepPrefixChars + keepSuffixChars, maxKeep);
    const prefixKeep = Math.floor(keep / 2);
    const suffixKeep = keep - prefixKeep;
    const replacement =
      clampPrefix(candidate.content, prefixKeep) +
      marker +
      clampWindow(candidate.content, candidate.content.length - suffixKeep, candidate.content.length);
    // 不严格变短就放弃：省下的 token 抵不过多出来的标记，还会改写 prefix-cache 的字节。
    if (replacement.length >= candidate.content.length) continue;
    replacements.set(candidate.index, replacement);
    const saved = candidate.tokens - countText(replacement);
    savedTokens += saved;
    remaining -= saved;
  }

  if (replacements.size === 0) return untouched;
  const next = messages.map((message, index) => {
    const replacement = replacements.get(index);
    return replacement === undefined ? message : { ...message, content: replacement };
  });
  return { messages: next, truncatedCount: replacements.size, savedTokens };
}
