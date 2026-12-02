// search_context 工具：检索压缩历史（summary 与归档条目），
// 把细节从被折叠的上下文中找回来。数据由 ctx.searchContext 注入。

import { appError, err, ok } from "../error/base.js";
import {
  buildExcerpt,
  rankSearchDocuments,
  type SearchDocument,
  type SearchHit,
} from "../context/search.js";
import type { ToolContext, ToolOutcome, ToolResult } from "./share/types.js";
import { DEFAULT_LIMIT, MAX_LIMIT} from "../env.js"

export interface SearchContextInput {
  query: string;
  limit?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// limit 缺省返回默认值；非法值返回 null（由调用方转成错误）。
function parseLimit(value: unknown): number | null {
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= 1 && value <= MAX_LIMIT ? value : null;
}

function formatMatches(query: string, hits: readonly SearchHit[]): string {
  if (hits.length === 0) {
    return `No matches in compressed context for "${query}".`;
  }

  const noun = hits.length === 1 ? "match" : "matches";
  const lines = [`Found ${hits.length} ${noun} in compressed context for "${query}".`, ""];
  hits.forEach((hit, index) => {
    const document = hit.document;
    const location = document.kind === "summary"
      ? `turn ${document.turnIndex}${document.blockId ? `, block ${document.blockId}` : ""}`
      : `turn ${document.turnIndex}`;
    lines.push(
      `${index + 1}. [${document.kind}] ${document.id} (${location}) — ` +
        buildExcerpt(document.text, query),
    );
    if (document.archiveFile) lines.push(`   source: ${document.archiveFile}`);
  });
  return lines.join("\n");
}

export async function executeSearchContext(
  input: SearchContextInput,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query.length === 0) {
    return err(
      appError(
        "SEARCH_CONTEXT_INVALID_ARGUMENT",
        "search_context requires a non-empty 'query' string.",
      ),
    );
  }

  const limit = parseLimit(input.limit);
  if (limit === null) {
    return err(
      appError(
        "SEARCH_CONTEXT_INVALID_ARGUMENT",
        `search_context 'limit' must be an integer between 1 and ${MAX_LIMIT}.`,
      ),
    );
  }

  const provider = ctx.searchContext;
  if (!provider) {
    return err(
      appError(
        "SEARCH_CONTEXT_UNAVAILABLE",
        "Context search is not available in this session yet (the context store is not wired).",
      ),
    );
  }

  let documents: readonly SearchDocument[];
  try {
    documents = await provider.search(query, limit);
  } catch (cause) {
    return err(
      appError("SEARCH_CONTEXT_FAILED", `Context search failed: ${errorText(cause)}`, cause),
    );
  }

  const hits = rankSearchDocuments(documents, query, limit);
  return ok<ToolResult>({
    content: [{ type: "text", text: formatMatches(query, hits) }],
    meta: {
      query,
      limit,
      matches: hits.map((hit) => ({
        id: hit.document.id,
        kind: hit.document.kind,
        score: hit.score,
        turnIndex: hit.document.turnIndex,
        ...(hit.document.blockId ? { blockId: hit.document.blockId } : {}),
        ...(hit.document.archiveFile ? { archiveFile: hit.document.archiveFile } : {}),
      })),
    },
  });
}
