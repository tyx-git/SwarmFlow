/** 模型选择交互流程：就绪检查、选择器取值、结果解析。 */

import type { CommandPickerPresentation } from "../../ui/index.js";

import { resolveModelSelection as resolveModelSelectionCore, type ResolvedModelSelection, parseProviderModelTarget } from "../../models/index.js";
import { ensureProviderCredential } from "../credential-flow.js";
import { resolveCredentialSlot } from "../../config/index.js";

import { hasOAuthTokens, readOAuthAccessToken } from "../../auth/index.js";
import { isTokenExpiring } from "../../auth/index.js";
import { ensureFreshToken } from "../../auth/index.js";

import { type ModelPickerOverrides, flatModelOptionsWithTree, modelOptionsWithTree } from "./picker-options.js";
import { createCommandPromptAdapter } from "../provider/credentials.js";
import { cmdModelLocalDiscover } from "../provider/discovery.js";
import { type CommandContext } from "../types.js";
import type { SessionLike } from "../../session/index.js";
import { errorMessage, SystemError } from "../../lib/index.js";

export function resolveModelSelection(
  session: SessionLike,
  target: string,
) {
  return resolveModelSelectionCore(session, target);
}

async function ensureModelSelectionReady(
  ctx: CommandContext,
  target: string,
): Promise<ResolvedModelSelection | undefined> {
  const parsedTarget = parseProviderModelTarget(target);
  const adapter = createCommandPromptAdapter(ctx);

  if (parsedTarget?.provider === "openai-codex") {
    const existingToken = readOAuthAccessToken();
    if (hasOAuthTokens() && existingToken && isTokenExpiring(existingToken)) {
      try {
        await ensureFreshToken();
        ctx.session.config?.invalidateModelsByProvider?.("openai-codex");
        if (ctx.session.primaryAgent?.modelConfig?.provider === "openai-codex") {
          ctx.session.reloadCurrentModelConfig?.();
        }
      } catch (err) {
        const message = errorMessage(err);
        ctx.session.appendErrorMessage?.(
          `OAuth token refresh failed: ${message}`,
          "oauth_refresh",
        );
      }
    }

    const currentToken = readOAuthAccessToken();
    const needsLogin = !hasOAuthTokens()
      || (currentToken && isTokenExpiring(currentToken));
    if (needsLogin && ctx.requestOAuthLogin) {
      const tokens = await ctx.requestOAuthLogin("codex");
      if (!tokens) return undefined;
      ctx.session.config?.invalidateModelsByProvider?.("openai-codex");
      if (ctx.session.primaryAgent?.modelConfig?.provider === "openai-codex") {
        ctx.session.reloadCurrentModelConfig?.();
      }
    } else if (needsLogin) {
      throw new SystemError(
        "OpenAI OAuth token is missing or expired.\n" +
        "Run 'swarmflow oauth' to log in.",
      );
    }
  }

  try {
    return resolveModelSelection(ctx.session, target);
  } catch (err) {
    if (parsedTarget && adapter) {
      const slot = resolveCredentialSlot(parsedTarget.provider);
      if (slot) {
        const result = await ensureProviderCredential(
          parsedTarget.provider,
          adapter,
          { mode: "model", allowReplaceExisting: false, homeDir: ctx.swarmflowHomeDir },
        );
        if (result.status === "skipped") return undefined;
        return resolveModelSelection(ctx.session, target);
      }
    }
    throw err;
  }
}

export async function pickResolvedModelSelection(
  ctx: CommandContext,
  opts?: {
    initialTarget?: string;
    treeOverrides?: ModelPickerOverrides;
    flatMessage?: string;
    picker?: CommandPickerPresentation;
  },
): Promise<ResolvedModelSelection | undefined> {
  let target = opts?.initialTarget?.trim() ?? "";

  while (true) {
    if (!target) {
      if (ctx.promptCommandPicker) {
        target = (await ctx.promptCommandPicker(
          modelOptionsWithTree({ session: ctx.session, store: ctx.store }, opts?.treeOverrides),
          opts?.picker,
        ))?.value ?? "";
      } else if (ctx.promptSelect) {
        const choice = await ctx.promptSelect({
          message: opts?.flatMessage ?? "Select model",
          options: flatModelOptionsWithTree({ session: ctx.session, store: ctx.store }, opts?.treeOverrides),
        });
        target = choice ?? "";
      } else {
        throw new SystemError("Interactive model selection is not available in this UI.");
      }
      if (!target) return undefined;
    }

    if (target.endsWith(":__discover__")) {
      await cmdModelLocalDiscover(ctx, target.split(":")[0]);
      target = "";
      continue;
    }

    return ensureModelSelectionReady(ctx, target);
  }
}
