// 长任务的需求召回：跑几十轮 → 中途压缩多次（每轮之间还在继续干活）→ 还能按需求把承载它的条目检索出来。
// 关键取舍：召回（rankSearchDocuments + 含归档原条目的索引）是系统能力，必须 100%；
// 摘要保留率取决于摘要器质量，所以同一份日志用「忠实」和「有损」两个摘要器各跑一遍：
// 忠实摘要器下保留率必须是 1.0（系统不能自己丢东西），有损摘要器下的损失只作指标上报，由检索兜底。
import {
  CompactFlow,
  ContextManager,
  JsonlContextLog,
  createAssistantText,
  createSystemPrompt,
  createTokenUpdate,
  createUserMessage,
  buildActiveContextView,
  projectToApiMessages,
  rankSearchDocuments,
  type LogEntry,
  type SearchDocument,
  type SummarizeRequest,
  type SummarizeResult,
} from "../../../src/context/index.js";
import { MemoryStore } from "../../context/helpers.js";
import { readJsonFile } from "./dataset.js";

export const RECALL_SYSTEM_PROMPT = "You are SwarmFlow, a coding agent. Follow the requirements stated by the user.";

export interface RecallRequirement {
  id: string;
  kind: string;
  anchor: string;
  statedAtTurn: number;
}

export interface RecallQuery {
  id: string;
  requirementId: string | null;
  query: string;
  expectTurn: number;
  topK: number;
  kind?: "supersession";
  mustOutrankTurn?: number;
}

export interface RecallScriptItem {
  turn?: number;
  role?: "user" | "assistant";
  text?: string;
  repeat?: { count: number; startTurn: number; of: { role: "user" | "assistant"; text: string }[] };
}

export interface RecallCompaction {
  atTurn: number;
  preserveRecentMessages: number;
}

export interface RecallCase {
  id: string;
  title: string;
  requirement: string;
  requirements: RecallRequirement[];
  script: RecallScriptItem[];
  compactions: RecallCompaction[];
  queries: RecallQuery[];
}

export type SummarizerMode = "faithful" | "lossy";

export interface RecallRound {
  round: number;
  atTurn: number;
  status: string;
  reason: string | null;
  appendedEntries: number;
  retainedIds: string[];
  missingIds: string[];
  archiveCount: number;
  visibleCount: number;
  summaryCount: number;
}

export interface RecallQueryResult {
  id: string;
  requirementId: string | null;
  kind: string | null;
  expectTurn: number;
  matched: boolean;
  hitRank: number | null;
  topTurns: number[];
}

export interface RecallOutcome {
  caseId: string;
  mode: SummarizerMode;
  rounds: RecallRound[];
  queries: RecallQueryResult[];
  recallRate: number;
  supersessionRate: number;
  systemPromptStable: boolean;
  archivesReachable: boolean;
  objectiveRetention: number;
  driftIds: string[];
  checkpointCount: number;
  archiveCount: number;
  logEntryCount: number;
  totalTurns: number;
}

export function loadRecallCase(): RecallCase {
  return readJsonFile<RecallCase>("context/recall-cases.json");
}

export function expandScript(
  script: readonly RecallScriptItem[],
): { turn: number; role: "user" | "assistant"; text: string }[] {
  const items: { turn: number; role: "user" | "assistant"; text: string }[] = [];
  for (const item of script) {
    if (item.repeat) {
      for (let index = 0; index < item.repeat.count; index += 1) {
        const turn = item.repeat.startTurn + index;
        for (const entry of item.repeat.of) {
          items.push({ turn, role: entry.role, text: entry.text.replaceAll("{i}", String(index + 1)) });
        }
      }
      continue;
    }
    items.push({ turn: item.turn ?? 0, role: item.role ?? "user", text: item.text ?? "" });
  }
  return items;
}

/**
 * 忠实摘要：范围里出现的需求原文全部保留（放最前面，避免被长度上限截掉）；
 * 有损摘要：只留范围前 100 字符，用来量化「摘要器退化时丢多少」。
 */
export function makeSummarize(mode: SummarizerMode, requirements: readonly RecallRequirement[]) {
  return async (request: SummarizeRequest): Promise<SummarizeResult> => {
    const summaries = request.ranges.map((range, index) => {
      const preserved = requirements
        .filter((requirement) => range.text.includes(requirement.anchor))
        .map((requirement) => `[${requirement.id}] ${requirement.anchor}`);
      const head = range.text.replaceAll(/\s+/g, " ").trim().slice(0, 100);
      const text = mode === "faithful" ? `${preserved.join("；")}｜${head}` : head;
      return { rangeIndex: index, text: text.slice(0, 240) };
    });
    const continuation = "当前目标：把命令转入后台；已完成前面的进度轮次；下一步继续核对超时分支。".repeat(6).slice(0, 240);
    return { summaries, continuation };
  };
}

function entryText(entry: LogEntry): string | null {
  const content = entry.content as Record<string, unknown> | null;
  if (content === null || typeof content !== "object") return null;
  const text = content["text"];
  return typeof text === "string" ? text : null;
}

function buildEntries(
  log: JsonlContextLog,
  items: readonly { turn: number; role: "user" | "assistant"; text: string }[],
): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const item of items) {
    entries.push(
      item.role === "user"
        ? createUserMessage(log.ids.next("user_message"), item.turn, item.text)
        : createAssistantText(log.ids.next("assistant_text"), item.turn, 1, item.text),
    );
    entries.push(
      createTokenUpdate(log.ids.next("token_update"), item.turn, { inputTokens: 600, outputTokens: 40, source: "estimate" }),
    );
  }
  return entries;
}

function activeText(log: JsonlContextLog): string {
  return projectToApiMessages(log.entries, { systemPrompt: RECALL_SYSTEM_PROMPT })
    .messages.map((message) => String(message["content"] ?? ""))
    .join("\n");
}

function systemMessage(log: JsonlContextLog): string {
  const messages = projectToApiMessages(log.entries, { systemPrompt: RECALL_SYSTEM_PROMPT }).messages;
  return String(messages[0]?.["content"] ?? "");
}

function buildIndex(log: JsonlContextLog): SearchDocument[] {
  // 已被更晚摘要覆盖的旧摘要不进索引：它们的正文已经被折叠进新摘要，
  // 留在索引里只会让同一条需求重复占满 topK，把承载需求的原始条目挤下去。
  const activeSummaryIds = new Set(buildActiveContextView(log.entries).summaries.map((summary) => summary.id));
  const documents: SearchDocument[] = [];
  for (const entry of log.entries) {
    if (entry.type === "summary" && !activeSummaryIds.has(entry.id)) continue;
    const text = entryText(entry);
    if (text === null || entry.apiRole === null) continue;
    documents.push({
      id: entry.id,
      kind: entry.type === "summary" ? "summary" : "entry",
      text,
      turnIndex: entry.turnIndex,
      timestamp: entry.timestamp,
      archiveFile: entry.archived ? (entry.meta["checkpointId"] as string | undefined) : undefined,
    });
  }
  return documents;
}

export async function runRecallCase(case_: RecallCase, mode: SummarizerMode): Promise<RecallOutcome> {
  const store = new MemoryStore();
  const log = new JsonlContextLog(store);
  const items = expandScript(case_.script);
  const flow = new CompactFlow({
    log,
    store,
    manager: new ContextManager({
      getModelConfig: () => ({ context_length: 1000, max_output_tokens: 200 }),
      getBudgetPercent: () => 100,
    }),
    summarize: makeSummarize(mode, case_.requirements),
    preserveRecentMessages: case_.compactions[0]?.preserveRecentMessages,
  });

  log.appendMany([createSystemPrompt(log.ids.next("system_prompt"), RECALL_SYSTEM_PROMPT)]);

  const rounds: RecallRound[] = [];
  let previousRetained: string[] | null = null;
  const driftIds = new Set<string>();
  const systemMessages: string[] = [];
  let cursor = 0;

  const appendUntil = (turn: number): number => {
    const batch = [];
    while (cursor < items.length && items[cursor].turn <= turn) {
      batch.push(items[cursor]);
      cursor += 1;
    }
    log.appendMany(buildEntries(log, batch));
    return batch.length;
  };

  for (const [index, plan] of case_.compactions.entries()) {
    const appendedEntries = appendUntil(plan.atTurn);
    const result = await flow.run("manual");
    await log.flush();

    const text = activeText(log);
    const retainedIds = case_.requirements.filter((requirement) => text.includes(requirement.anchor)).map((r) => r.id);
    const missingIds = case_.requirements.filter((requirement) => !text.includes(requirement.anchor)).map((r) => r.id);
    if (previousRetained) {
      for (const id of previousRetained) if (!retainedIds.includes(id)) driftIds.add(id);
    }
    previousRetained = retainedIds;
    systemMessages.push(systemMessage(log));

    rounds.push({
      round: index + 1,
      atTurn: plan.atTurn,
      status: result.status,
      reason: result.status === "skipped" ? result.reason : null,
      appendedEntries,
      retainedIds,
      missingIds,
      archiveCount: store.archives.length,
      visibleCount: log.entries.filter((entry) => entry.apiRole !== null && entry.archived !== true).length,
      summaryCount: log.entries.filter((entry) => entry.type === "summary").length,
    });
  }

  // 压缩之后任务还在继续：把剩余轮次做完，再验证「早先的需求」仍然可召回。
  appendUntil(Number.POSITIVE_INFINITY);
  await log.flush();

  const index_ = buildIndex(log);
  const queries: RecallQueryResult[] = case_.queries.map((query) => {
    const hits = rankSearchDocuments(index_, query.query, query.topK);
    const hitRank = hits.findIndex((hit) => hit.document.turnIndex === query.expectTurn);
    let matched = hitRank !== -1;
    if (matched && query.kind === "supersession" && query.mustOutrankTurn !== undefined) {
      const olderRank = hits.findIndex((hit) => hit.document.turnIndex === query.mustOutrankTurn);
      matched = olderRank === -1 || hitRank < olderRank;
    }
    return {
      id: query.id,
      requirementId: query.requirementId,
      kind: query.kind ?? null,
      expectTurn: query.expectTurn,
      matched,
      hitRank: hitRank === -1 ? null : hitRank + 1,
      topTurns: hits.map((hit) => hit.document.turnIndex),
    };
  });

  const supersessionQueries = queries.filter((query) => query.kind === "supersession");
  const finalRetained = rounds.at(-1)?.retainedIds.length ?? 0;

  return {
    caseId: case_.id,
    mode,
    rounds,
    queries,
    recallRate: queries.length === 0 ? 0 : queries.filter((query) => query.matched).length / queries.length,
    supersessionRate:
      supersessionQueries.length === 0
        ? 1
        : supersessionQueries.filter((query) => query.matched).length / supersessionQueries.length,
    systemPromptStable: systemMessages.length > 0 && systemMessages.every((message) => message === systemMessages[0]),
    archivesReachable: store.archives.every((archive) =>
      archive.entries.every((entry) => log.entries.some((candidate) => candidate.id === entry.id)),
    ),
    objectiveRetention: case_.requirements.length === 0 ? 0 : finalRetained / case_.requirements.length,
    driftIds: [...driftIds],
    checkpointCount: store.archives.length,
    archiveCount: store.archives.length,
    logEntryCount: log.entries.length,
    totalTurns: items.length,
  };
}

export function recallSnapshot(outcome: RecallOutcome): Record<string, number | string | string[]> {
  return {
    caseId: outcome.caseId,
    mode: outcome.mode,
    rounds: outcome.rounds.length,
    turns: outcome.totalTurns,
    logEntryCount: outcome.logEntryCount,
    checkpoints: outcome.checkpointCount,
    requirementRecall: outcome.recallRate,
    supersessionAccuracy: outcome.supersessionRate,
    objectiveRetention: outcome.objectiveRetention,
    systemPromptStable: outcome.systemPromptStable ? "yes" : "no",
    archivesReachable: outcome.archivesReachable ? "yes" : "no",
    driftIds: outcome.driftIds,
  };
}
