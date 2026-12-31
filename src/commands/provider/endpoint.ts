/** 端点连通性测试与自定义模型条目注册。 */

import { type UiText } from "../../ui/index.js";

import { wireProtocolFromStored } from "../../config/index.js";
import { PROVIDER_PROBE_TIMEOUT_MS } from "../../env.js";
import { errorMessage } from "../../lib/index.js";

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return n % 1_000_000 === 0 ? `${n / 1_000_000}M` : `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}K`;
}

/**
 * 从用户输入的显示名称派生 provider id。
 *
 * 中文等 Unicode 文字/数字是合法的 id 字符：provider id 只作为 settings 键、
 * 模型配置名前缀和内部寻址使用，JSON 键与 `provider:model` 解析都支持它们。
 * 只把标点/空白折叠成 "-"；完全不含文字或数字的名称才回落到 "custom"。
 */
export function slugifyProviderId(label: string): string {
  return label
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "custom";
}

/** 在 `<baseId>` 已被占用时依次尝试 `<baseId>_2`、`<baseId>_3`。 */
export function resolveUniqueProviderId(baseId: string, isTaken: (id: string) => boolean): string {
  let id = baseId;
  for (let i = 2; isTaken(id); i++) id = `${baseId}_${i}`;
  return id;
}

/* 自定义端点的最佳可达性探测。 */
export async function testEndpoint(baseUrl: string, apiKey: string | undefined, protocol: string, t: UiText): Promise<{ ok: boolean; detail: string }> {
  if (wireProtocolFromStored(protocol) !== "openai-chat-completions") {
    return { ok: true, detail: t.get(["Commands", "/provider", "custom", "endpointSkipped"]) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_PROBE_TIMEOUT_MS);
  try {
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    const headers: Record<string, string> = {};
    if (apiKey && apiKey !== "local") headers["Authorization"] = `Bearer ${apiKey}`;
    const res = await fetch(url, { headers, signal: controller.signal });
    if (res.ok) {
      return { ok: true, detail: t.get(["Commands", "/provider", "custom", "endpointHttp"], { status: res.status }) };
    }
    const suffix = res.status === 401 || res.status === 403
      ? t.language === "zh" ? " — 请检查 API 密钥" : " — check API key"
      : "";
    return { ok: false, detail: t.get(["Commands", "/provider", "custom", "endpointHttpError"], { status: res.status, suffix }) };
  } catch (e) {
    return {
      ok: false,
      detail: t.get(["Commands", "/provider", "custom", "endpointUnreachable"], {
        message: errorMessage(e),
      }),
    };
  } finally {
    clearTimeout(timer);
  }
}
