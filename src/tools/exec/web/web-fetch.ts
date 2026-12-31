/**
 * Web fetch 工具 — 获取 URL 内容并转换 HTML 为可读文本。
 *
 * 默认路径：
 *  1. 尝试 Jina Reader 以获得更高质量的提取
 *  2. 在速率限制或网络故障时回退到本地 fetch/提取路径
 */

import { isIP } from "node:net";
import type { ToolDef } from "../../../providers/index.js";
import { ToolErrorCode, ToolResult } from "../../../providers/index.js";
import { truncateMiddle } from "../../runtime/output-truncation.js";

// ------------------------------------------------------------------
// 常量
// ------------------------------------------------------------------

import {
  JINA_READER_PREFIX,
  WEB_FETCH_MAX_CONTENT_LENGTH as FETCH_MAX_CONTENT_LENGTH,
  WEB_FETCH_MAX_REDIRECTS as LOCAL_MAX_REDIRECTS,
  WEB_FETCH_OUTPUT_MAX_CHARS as OUTPUT_MAX_CHARS,
  WEB_FETCH_TIMEOUT_MS as FETCH_TIMEOUT_MS,
} from "../../../env.js";
import { SystemError, errorMessage } from "../../../lib/index.js";

// ------------------------------------------------------------------
// 工具定义
// ------------------------------------------------------------------

export const WEB_FETCH: ToolDef = {
  name: "web_fetch",
  description:
    "Fetch an http/https URL and return its content as readable text: the HTML is flattened into a " +
    "markdown-like form, dropping navigation, ads and boilerplate. Extraction runs remotely first and falls " +
    "back to local parsing when that fails. Large pages are truncated. " +
    "Use this to read documentation, issues or articles by URL; use web_search when you do not have a URL yet.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "the URL to get (must be http or https).",
      },
      prompt: {
        type: "string",
        description:
          "optional hint describing what you are looking for; " +
          "it is recorded with the call but does not filter or alter the extracted content.",
      },
    },
    required: ["url"],
  },
  summaryTemplate: "{agent} are fetching {url}",
  tuiPolicy: { partialReveal: { completeArgs: ["url"] } },
};

// ------------------------------------------------------------------
// HTML 到可读文本转换器
// ------------------------------------------------------------------

/**
 * linkedom / turndown / readability 只在真正抓网页时才需要，
 * 并且只在"本地提取"这条兜底路径上用到。三者冷启动 import 合计约 400ms，
 * 对从不调用 web_fetch 的用户是纯粹的浪费 —— 因此全部按需加载。
 */
type ReadabilityCtor = typeof import("@mozilla/readability")["Readability"];
type ParseHtmlFn = typeof import("linkedom")["parseHTML"];
type TurndownModule = typeof import("turndown");
type TurndownServiceCtor = TurndownModule extends { default: infer D } ? D : TurndownModule;

let parseHtmlFn: ParseHtmlFn | null = null;
let ReadabilityCtor: ReadabilityCtor | null = null;
let TurndownServiceCtor: TurndownServiceCtor | null = null;
let turndownInstance: InstanceType<TurndownServiceCtor> | null = null;

async function loadExtractors(): Promise<void> {
  if (!parseHtmlFn) {
    parseHtmlFn = (await import("linkedom")).parseHTML;
  }
  if (!ReadabilityCtor) {
    ReadabilityCtor = (await import("@mozilla/readability")).Readability;
  }
  if (!TurndownServiceCtor) {
    const mod = (await import("turndown")) as unknown as {
      default?: TurndownServiceCtor;
    } & TurndownModule;
    TurndownServiceCtor = mod.default ?? (mod as unknown as TurndownServiceCtor);
  }
  if (!turndownInstance) {
    turndownInstance = new TurndownServiceCtor({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
    });
  }
}

function cleanupText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function removeNoisyElements(document: Document): void {
  for (const selector of ["script", "style", "noscript", "nav", "header", "footer", "aside"]) {
    for (const node of Array.from(document.querySelectorAll(selector))) {
      node.remove();
    }
  }
}

/**
 * 使用低维护 library 链将 HTML 转换为可读的 markdown：
 * Readability 尽可能提取主要文章，Turndown 将
 * 剩余的 HTML 转换为 markdown。如果提取失败，回退到 body HTML。
 */
async function htmlToMarkdown(html: string): Promise<string> {
  await loadExtractors();
  const { document } = parseHtmlFn!(html);
  removeNoisyElements(document);
  const explicitMain = document.querySelector("article, main")?.innerHTML;
  const article = new ReadabilityCtor!(document, { keepClasses: false }).parse();
  const source = explicitMain || article?.content || document.body?.innerHTML || html;
  return cleanupText(turndownInstance!.turndown(source));
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIpv6(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "::" ||
    host === "::1" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80:") ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:10.") ||
    host.startsWith("::ffff:192.168.") ||
    /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

function validateFetchUrl(parsed: URL): string | null {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Only http and https URLs are supported. Got: ${parsed.protocol}`;
  }

  if (parsed.username || parsed.password) {
    return "URLs with embedded credentials are not allowed.";
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "local"
  ) {
    return `Refusing to fetch local hostname: ${parsed.hostname}`;
  }

  const ipKind = isIP(hostname);
  if (ipKind === 4 && isPrivateIpv4(hostname)) {
    return `Refusing to fetch private IP address: ${parsed.hostname}`;
  }
  if (ipKind === 6 && isPrivateIpv6(hostname)) {
    return `Refusing to fetch private IP address: ${parsed.hostname}`;
  }

  return null;
}

// ------------------------------------------------------------------
// 执行器
// ------------------------------------------------------------------

/**
 * prompt 参数目前不参与提取：远端 Jina 与本地兜底路径都不读取它。
 * 因此工具描述只承诺“随调用记录”，不得声称会回显到输出头。
 */
export async function toolWebFetch(
  url: string,
  _prompt?: string,
  opts: { signal?: AbortSignal } = {},
): Promise<string | ToolResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return ToolResult.error(ToolErrorCode.ToolArgInvalid, `Invalid URL: ${url}`);
  }

  const validationError = validateFetchUrl(parsed);
  if (validationError) {
    return ToolResult.error(ToolErrorCode.CommandDenied, validationError);
  }

  const normalizedUrl = parsed.toString();

  if (opts.signal?.aborted) {
    return ToolResult.error(ToolErrorCode.Unknown, "web_fetch was interrupted.");
  }

  try {
    const jinaOutput = await fetchViaJina(normalizedUrl, opts.signal);
    if (jinaOutput) return jinaOutput;
  } catch {
    // 回退到本地提取。
  }

  if (opts.signal?.aborted) {
    return ToolResult.error(ToolErrorCode.Unknown, "web_fetch was interrupted.");
  }

  return fetchLocally(normalizedUrl, opts.signal);
}

/**
 * 三态结果，用于调用者区分超时/中断。
 */
interface FetchFailure {
  kind: "timeout" | "interrupted" | "error";
  message: string;
}

function isFetchFailure(e: unknown): e is FetchFailure {
  return typeof e === "object" && e !== null && "kind" in e && "message" in e;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let externalAborted = false;
  let timedOut = false;

  // 如果调用方已经取消，则短路。
  if (externalSignal?.aborted) {
    throw { kind: "interrupted", message: "web_fetch interrupted before the request started." } satisfies FetchFailure;
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new SystemError("fetch-timeout"));
  }, FETCH_TIMEOUT_MS);
  const onExternalAbort = () => {
    externalAborted = true;
    controller.abort(new SystemError("external-abort"));
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (e) {
    if (externalAborted) {
      throw {
        kind: "interrupted",
        message: "web_fetch was interrupted during the acquisition process.",
      } satisfies FetchFailure;
    }
    if (timedOut || (e instanceof Error && e.name === "AbortError")) {
      throw {
        kind: "timeout",
        message: `the request timed out (more than ${FETCH_TIMEOUT_MS / 1000} seconds.`,
      } satisfies FetchFailure;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

function buildOutput(
  url: string,
  body: string,
): string {
  return `# Content from ${url}\n\n${body}`;
}

function normalizeOutput(output: string): string {
  // 对称的头尾截断：长页面通常在顶部有导航，在底部有结论/FAQ/后续步骤
  // 保留两者比丢弃尾部更有用。
  return truncateMiddle(output.trim(), OUTPUT_MAX_CHARS);
}

function stripJinaMetadata(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const markers = [
    "\nMarkdown Content:\n",
    "\nContent:\n",
  ];
  for (const marker of markers) {
    const idx = normalized.indexOf(marker);
    if (idx >= 0) {
      const body = normalized.slice(idx + marker.length).trim();
      if (body) return body;
    }
  }
  return normalized;
}

async function fetchViaJina(
  url: string,
  externalSignal?: AbortSignal,
): Promise<string | ToolResult | null> {
  const response = await fetchWithTimeout(JINA_READER_PREFIX + url, {
    headers: {
      "User-Agent": "swarmflow/1.0 (web_fetch tool)",
      Accept: "text/plain, text/markdown;q=0.9, */*;q=0.1",
    },
    redirect: "follow",
  }, externalSignal);

  if (!response.ok) {
    if (
      response.status === 403 ||
      response.status === 408 ||
      response.status === 409 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      return null;
    }
    return ToolResult.error(
      ToolErrorCode.Unknown,
      `HTTP ${response.status} ${response.statusText} for ${url}`,
    );
  }

  const body = normalizeOutput(stripJinaMetadata(await response.text()));
  if (!body) {
    return null;
  }

  return buildOutput(url, body);
}

async function fetchLocallyWithRedirects(
  url: string,
  externalSignal?: AbortSignal,
): Promise<{ response: Response; finalUrl: string }> {
  let current = url;
  for (let redirectCount = 0; redirectCount <= LOCAL_MAX_REDIRECTS; redirectCount++) {
    const response = await fetchWithTimeout(current, {
      headers: {
        "User-Agent": "swarmflow/1.0 (web_fetch tool)",
        Accept: "text/html, application/json, text/plain, */*",
      },
      redirect: "manual",
    }, externalSignal);

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { response, finalUrl: current };
    }

    const location = response.headers.get("location");
    if (!location) return { response, finalUrl: current };

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return { response, finalUrl: current };
    }

    const validationError = validateFetchUrl(next);
    if (validationError) {
      throw {
        kind: "error",
        message: `Redirect target rejected: ${validationError}`,
      } satisfies FetchFailure;
    }

    current = next.toString();
  }

  throw {
    kind: "error",
    message: `too many redirects（limit ${LOCAL_MAX_REDIRECTS} ）。`,
  } satisfies FetchFailure;
}

async function fetchLocally(
  url: string,
  externalSignal?: AbortSignal,
): Promise<string | ToolResult> {
  let response: Response;
  let finalUrl = url;
  try {
    const fetched = await fetchLocallyWithRedirects(url, externalSignal);
    response = fetched.response;
    finalUrl = fetched.finalUrl;
  } catch (e) {
    if (isFetchFailure(e)) {
      return ToolResult.error(ToolErrorCode.Unknown, e.message);
    }
    return ToolResult.error(ToolErrorCode.Unknown, `Fetch failed: ${errorMessage(e)}`, { cause: e });
  }

  if (!response.ok) {
    return ToolResult.error(
      ToolErrorCode.Unknown,
      `HTTP ${response.status} ${response.statusText} for ${finalUrl}`,
    );
  }

  const contentLength = response.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > FETCH_MAX_CONTENT_LENGTH) {
    return ToolResult.error(
      ToolErrorCode.ToolArgInvalid,
      `Response is too large (${Math.round(parseInt(contentLength, 10) / 1024 / 1024)} MB; limit ${FETCH_MAX_CONTENT_LENGTH / 1024 / 1024} MB).`,
    );
  }

  let body: string;
  try {
    body = await response.text();
  } catch (e) {
    return ToolResult.error(
      ToolErrorCode.Unknown,
      `Failed to read the response body: ${errorMessage(e)}`,
      { cause: e },
    );
  }

  if (body.length > FETCH_MAX_CONTENT_LENGTH) {
    body = body.slice(0, FETCH_MAX_CONTENT_LENGTH);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isHTML = contentType.includes("text/html");
  const isJSON = contentType.includes("application/json");

  let output: string;
  if (isHTML) {
    output = await htmlToMarkdown(body);
  } else if (isJSON) {
    try {
      output = JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      output = body;
    }
  } else {
    output = body;
  }

  return buildOutput(finalUrl, normalizeOutput(output));
}
