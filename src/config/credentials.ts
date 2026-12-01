/** 提供者凭据槽位与本地密钥存储。 */
import { setDotenvKey, unsetDotenvKey, getDotenvKey } from "./dotenv.js";
import { providerApiKeyName } from "../providers/index.js";
import { findProviderPreset } from "../providers/index.js";

// ------------------------------------------------------------------
// 凭据槽位 — 密钥只存放在 `~/.swarmflow/.env`。OAuth 与本地
// provider 没有可管理的密钥，返回 `undefined`。
// ------------------------------------------------------------------

export type CredentialSlotKind = "api_key" | "custom";

export interface CredentialSlot {
  providerId: string;
  kind: CredentialSlotKind;
  /** 保存密钥的 ~/.swarmflow/.env key 名。 */
  apiKeyName: string;
  /** 人类友好的提供者标签。 */
  label: string;
}

/**
 * 解析提供者的凭据槽位，如果没有可管理的密钥则返回 undefined
 *（OAuth/本地）。自定义（非注册表）提供者使用同一套派生命名。
 */
export function resolveCredentialSlot(
  providerId: string,
  opts?: { label?: string },
): CredentialSlot | undefined {
  const preset = findProviderPreset(providerId);
  if (preset) {
    if (preset.credentialKind === "oauth" || preset.credentialKind === "local") {
      return undefined;
    }
    return {
      providerId,
      kind: "api_key",
      apiKeyName: preset.apiKeyName ?? providerApiKeyName(providerId),
      label: preset.name,
    };
  }
  return {
    providerId,
    kind: "custom",
    apiKeyName: providerApiKeyName(providerId),
    label: opts?.label ?? providerId,
  };
}

/** 当前槽位的密钥值（修整后非空），或 undefined。 */
export function currentCredentialKey(slot: CredentialSlot): string | undefined {
  const raw = getDotenvKey(slot.apiKeyName);
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

export function isCredentialConfigured(slot: CredentialSlot): boolean {
  return currentCredentialKey(slot) !== undefined;
}

/** 遮蔽密钥以用于显示，例如 "ends —3f9"。 */
export function maskKey(key: string): string {
  const tail = key.trim().slice(-4);
  return tail ? `ends —${tail}` : "saved";
}

// ------------------------------------------------------------------
// 写操作 — 只写/删底层的 .env 变量。
// ------------------------------------------------------------------

export function setCredentialKey(slot: CredentialSlot, value: string, homeDir?: string): void {
  setDotenvKey(slot.apiKeyName, value.trim(), homeDir);
}

export function removeCredentialKey(slot: CredentialSlot, homeDir?: string): void {
  unsetDotenvKey(slot.apiKeyName, homeDir);
}
