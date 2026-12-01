/**
 * auth 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { currentCredentialKey, ensureProviderCredential, isCredentialConfigured, maskKey, resolveCredentialSlot, runCredentialManageFlow } from "./credential-flow.js";
export type { CredentialPromptAdapter, PromptSecretRequest, PromptSelectRequest } from "./credential-flow.js";
export { getCodexAccountId, isTokenExpiring } from "./openai/jwt.js";
export { ensureFreshToken, forceRefreshToken } from "./openai/refresh.js";
export { clearOAuthTokens, hasOAuthTokens, readOAuthAccessToken } from "./openai/token-store.js";
