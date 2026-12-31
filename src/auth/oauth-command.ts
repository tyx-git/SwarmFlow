/** `swarmflow oauth` 子命令：Codex 的 login/status/logout 交互与终端输出。 */

import { confirm, select } from "@inquirer/prompts";

import { deviceCodeLogin } from "./openai/device-code-flow.js";
import { getTokenExpiry, isTokenExpiring } from "./openai/jwt.js";
import { browserLogin } from "./openai/pkce-flow.js";
import { ensureFreshToken } from "./openai/refresh.js";
import { type OAuthTokens, authStorePath, clearOAuthTokens, hasOAuthTokens, loadAuthStore, readOAuthAccessToken, saveOAuthTokens } from "./openai/token-store.js";
import { errorMessage } from "../lib/index.js";

// =============================================================================
// 常量
// =============================================================================

type OAuthAction = "login" | "status" | "logout";

/** 判断错误是否由用户取消 prompt 导致。 */
function isUserCancel(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (
    (err as { name?: string }).name === "ExitPromptError" ||
    (err as { code?: string }).code === "ERR_USE_AFTER_CANCEL"
  );
}

// -----------------------------------------------------------------------------
// Codex（OpenAI ChatGPT）处理器
// -----------------------------------------------------------------------------

/** 询问用户选择登录方式（浏览器或设备码）。 */
async function codexPerformLogin(): Promise<OAuthTokens> {
  const method = await select({
    message: "Login method",
    choices: [
      { name: "Browser login (recommended)", value: "browser" },
      { name: "Device code (SSH / headless)", value: "device" },
    ],
  });

  if (method === "browser") {
    return browserLogin();
  }
  return deviceCodeLogin();
}

/** Codex 登录流程：检查已有令牌 → 决定刷新或重新登录。 */
async function codexLogin(): Promise<void> {
  // 检查是否已登录
  if (hasOAuthTokens()) {
    const token = readOAuthAccessToken()!;
    const expiry = getTokenExpiry(token);
    const expiryStr = expiry ? expiry.toLocaleString() : "unknown";
    const expired = expiry ? expiry.getTime() < Date.now() : false;
    const tokenStatus = expired ? "expired" : "valid";

    console.log(`  Existing Codex login found (token ${tokenStatus}, expires: ${expiryStr})`);
    try {
      const reLogin = await confirm({
        message: "Re-authenticate with a new login?",
        default: false,
      });
      if (!reLogin) {
        if (expired || isTokenExpiring(token)) {
          console.log("  Refreshing token...");
          try {
            await ensureFreshToken();
            console.log("  Token refreshed successfully.");
          } catch (err) {
            console.error(
              `  Token refresh failed: ${errorMessage(err)}`,
            );
            console.log("  Please re-authenticate.");
          }
        } else {
          console.log("  Using existing login.");
        }
        return;
      }
    } catch (err) {
      if (isUserCancel(err)) {
        console.log("\n  Cancelled.");
        return;
      }
      throw err;
    }
  }

  const tokens = await codexPerformLogin();
  saveOAuthTokens(tokens);
  console.log();
  console.log("  Codex login successful!");
  console.log("  OAuth tokens saved to ~/.swarmflow/state/oauth.json");
  console.log();
  console.log(
    "  To use with swarmflow, run 'swarmflow init' and select",
  );
  console.log("  'OpenAI (ChatGPT Login)'.");
  console.log("  If it is already configured, you can switch to it later with '/model'.");
  console.log();
}

/** 返回 Codex 状态的多行描述。 */
function codexStatusLines(): string[] {
  const lines: string[] = [];
  lines.push("  OpenAI ChatGPT (Codex)");
  if (!hasOAuthTokens()) {
    lines.push("    Status:       not logged in");
    return lines;
  }
  const token = readOAuthAccessToken()!;
  const expiry = getTokenExpiry(token);
  const expiryStr = expiry ? expiry.toLocaleString() : "unknown";
  const expired = expiry ? expiry.getTime() < Date.now() : false;
  const expiring = isTokenExpiring(token);

  const store = loadAuthStore();
  const lastRefresh = store.openai_codex?.last_refresh ?? "unknown";

  lines.push(`    Status:       ${expired ? "expired" : expiring ? "expiring soon" : "active"}`);
  lines.push(`    Expires:      ${expiryStr}`);
  lines.push(`    Last refresh: ${lastRefresh}`);
  return lines;
}

/** 清除 Codex OAuth 令牌。 */
function codexLogout(): void {
  if (!hasOAuthTokens()) {
    console.log("  Codex: not logged in — nothing to clear.");
    return;
  }
  clearOAuthTokens();
  console.log("  Codex OAuth tokens cleared.");
}

/** 打印 Codex 的 OAuth 状态。 */
function printStatus(): void {
  console.log("  swarmflow OAuth Status");
  console.log();
  for (const line of codexStatusLines()) console.log(line);
  console.log();
  console.log(`  Auth store:   ${authStorePath()}`);
}

/** 将字符串规范化为 codex。 */
function normalizeService(raw?: string): "codex" | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "codex" || v === "openai" || v === "openai-codex" || v === "chatgpt") {
    return "codex";
  }
  return null;
}

// -----------------------------------------------------------------------------
// 公共入口点
// -----------------------------------------------------------------------------

/**
 * `swarmflow oauth [action] [service]` 的入口点。
 *
 * 两个参数均可选。action 为空时默认 login。
 */
export async function oauthCommand(
  action?: string,
  service?: string,
): Promise<void> {
  const normalized = (action ?? "").trim().toLowerCase();

  console.log();
  console.log("  ┌──────────────────────────────────────────────┐");
  console.log("  │           swarmflow OAuth Login              │");
  console.log("  └──────────────────────────────────────────────┘");
  console.log();

  let act: OAuthAction;
  switch (normalized) {
    case "":
    case "login":
      act = "login";
      break;
    case "status":
      act = "status";
      break;
    case "logout":
      act = "logout";
      break;
    default:
      console.log(`  Unknown action: ${normalized}`);
      console.log("  Usage: swarmflow oauth [login|status|logout] [codex]");
      return;
  }

  if (normalizeService(service) === null && service !== undefined && service.trim() !== "") {
    console.log(`  Unknown service: ${service}`);
    console.log("  Usage: swarmflow oauth [login|status|logout] [codex]");
    return;
  }

  if (act === "status") {
    printStatus();
    return;
  }

  if (act === "login") await codexLogin();
  else codexLogout();
}
