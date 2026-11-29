import { setDotenvKey, unsetDotenvKey, getDotenvKey } from "../lifecycle/dotenv.js";
import { providerApiKeyName } from "./provider-specs.js";
import { findProviderPreset } from "./presets.js";
import type { InputAreaPickerConfig } from "../ui/picker.js";
import { createUiText, getUiLanguage, type UiText } from "../ui/text.js";

export interface PromptChoice {
  label: string;
  value: string;
  description?: string;
}

export interface PromptSelectRequest extends InputAreaPickerConfig {
  message: string;
  options: PromptChoice[];
}

export interface PromptSecretRequest extends InputAreaPickerConfig {
  message: string;
  allowEmpty?: boolean;
}

export interface CredentialPromptAdapter {
  select(request: PromptSelectRequest): Promise<string | undefined>;
  secret(request: PromptSecretRequest): Promise<string | undefined>;
}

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

function providerLabel(providerId: string): string {
  return findProviderPreset(providerId)?.name ?? providerId;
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

function describeCurrentKey(slot: CredentialSlot, t: UiText): string {
  const key = currentCredentialKey(slot);
  return key
    ? `${t.get(["Commands", "/provider", "credential", "keepCurrent"])} (${maskKey(key)})`
    : t.get(["Commands", "/provider", "credential", "currentDescription"], { keyName: slot.apiKeyName });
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

// ------------------------------------------------------------------
// 交互流程
// ------------------------------------------------------------------

export interface EnsureCredentialOptions {
  /** 对于自定义提供者的显示标签（注册表提供者忽略它）。 */
  mode: "init" | "model";
  allowReplaceExisting?: boolean;
  homeDir?: string;

  label?: string;
}

export interface EnsureCredentialResult {
  status: "configured" | "skipped";
  source?: "existing" | "pasted";
  apiKeyName: string;
}

async function configureNewKey(
  slot: CredentialSlot,
  adapter: CredentialPromptAdapter,
  options: EnsureCredentialOptions,
  cancelLabel: string,
): Promise<EnsureCredentialResult> {
  const t = createUiText(getUiLanguage(options.homeDir));
  const choice = await adapter.select({
    message: `${slot.label}：${t.language === "zh" ? "配置 API 密钥" : "Configure the API key"}`,
    options: [
      {
        label: t.get(["Commands", "/provider", "credential", "paste"]),
        value: "paste",
        description: t.get(["Commands", "/provider", "credential", "saveAs"], { keyName: slot.apiKeyName }),
      },
      {
        label: cancelLabel,
        value: "cancel",
        description: options.mode === "init"
          ? (t.language === "zh" ? "暂时不配置此供应商" : "Leave this provider unconfigured for now")
          : (t.language === "zh" ? "取消模型切换" : "Abort model switching"),
      },
    ],
  });

  if (!choice || choice === "cancel") {
    return { status: "skipped", apiKeyName: slot.apiKeyName };
  }

  while (true) {
    const pasted = await adapter.secret({
      message: t.get(["Commands", "/provider", "credential", "pasteMessage"], { label: slot.label }),
      allowEmpty: false,
    });
    if (pasted === undefined) {
      return { status: "skipped", apiKeyName: slot.apiKeyName };
    }
    if (pasted.trim() === "") continue;
    setCredentialKey(slot, pasted.trim(), options.homeDir);
    return { status: "configured", source: "pasted", apiKeyName: slot.apiKeyName };
  }
}

/**
 * 确保提供者的 API 密钥已配置，可选择替换现有密钥。
 * 由 init（保持/替换，不删除）和 `/model` 在凭据缺失时使用。
 * 对于没有可管理密钥的提供者抛出异常。
 */
export async function ensureProviderCredential(
  providerId: string,
  adapter: CredentialPromptAdapter,
  options: EnsureCredentialOptions,
): Promise<EnsureCredentialResult> {
  const t = createUiText(getUiLanguage(options.homeDir));
  const slot = resolveCredentialSlot(providerId, { label: options.label });
  if (!slot) {
    throw new Error(`Provider '${providerId}' does not use a manageable API key.`);
  }

  const cancelLabel = options.mode === "init"
    ? (t.language === "zh" ? "跳过" : "Skip")
    : t.get(["Commands", "/provider", "credential", "cancel"]);

  if (isCredentialConfigured(slot)) {
    if (!options.allowReplaceExisting) {
      return { status: "configured", source: "existing", apiKeyName: slot.apiKeyName };
    }

    const existingChoice = await adapter.select({
      message: t.get(["Commands", "/provider", "credential", "savedExists"], { label: slot.label }),
      options: [
        { label: t.get(["Commands", "/provider", "credential", "keepCurrent"]), value: "keep", description: describeCurrentKey(slot, t) },
        {
          label: t.get(["Commands", "/provider", "credential", "replace"]),
          value: "replace",
          description: t.get(["Commands", "/provider", "credential", "replaceDescription"]),
        },
        { label: cancelLabel, value: "cancel", description: t.get(["Commands", "/provider", "credential", "unchanged"]) },
      ],
    });

    if (existingChoice === "keep") {
      return { status: "configured", source: "existing", apiKeyName: slot.apiKeyName };
    }
    if (!existingChoice || existingChoice === "cancel") {
      return { status: "skipped", apiKeyName: slot.apiKeyName };
    }
  }

  return configureNewKey(slot, adapter, options, cancelLabel);
}

// ------------------------------------------------------------------
// 完整的管理流程（`/provider` 子流程）：设置 / 替换 / 删除。
// ------------------------------------------------------------------

export interface ManageCredentialResult {
  status: "configured" | "removed" | "skipped";
  source?: "pasted";
  apiKeyName: string;
  label: string;
}

export async function runCredentialManageFlow(
  providerId: string,
  adapter: CredentialPromptAdapter,
  opts?: { homeDir?: string; label?: string },
): Promise<ManageCredentialResult> {
  const t = createUiText(getUiLanguage(opts?.homeDir));
  const slot = resolveCredentialSlot(providerId, { label: opts?.label });
  if (!slot) {
    throw new Error(`Provider '${providerId}' does not use a manageable API key.`);
  }

  const configured = isCredentialConfigured(slot);

  const options: PromptChoice[] = [];
  if (configured) {
    options.push({ label: t.get(["Commands", "/provider", "credential", "replace"]), value: "replace", description: describeCurrentKey(slot, t) });
  } else {
    options.push({ label: t.get(["Commands", "/provider", "credential", "set"]), value: "set", description: t.get(["Commands", "/provider", "credential", "saveAs"], { keyName: slot.apiKeyName }) });
  }
  if (configured) {
    options.push({ label: t.get(["Commands", "/provider", "credential", "remove"]), value: "remove", description: t.get(["Commands", "/provider", "credential", "removeSaved"], { keyName: slot.apiKeyName }) });
  }
  options.push({ label: t.get(["Commands", "/provider", "credential", "cancel"]), value: "cancel" });

  const action = await adapter.select({ message: `${slot.label} — ${t.get(["Commands", "/provider", "credential", "title"])}`, options });
  if (!action || action === "cancel") {
    return { status: "skipped", apiKeyName: slot.apiKeyName, label: slot.label };
  }

  if (action === "remove") {
    const confirm = await adapter.select({
      message: t.get(["Commands", "/provider", "credential", "confirmRemove"], { label: slot.label }),
      options: [
        { label: t.get(["Commands", "/provider", "credential", "yesRemove"]), value: "yes" },
        { label: t.get(["Commands", "/provider", "credential", "cancelAction"]), value: "no" },
      ],
    });
    if (confirm !== "yes") {
      return { status: "skipped", apiKeyName: slot.apiKeyName, label: slot.label };
    }
    removeCredentialKey(slot, opts?.homeDir);
    return { status: "removed", apiKeyName: slot.apiKeyName, label: slot.label };
  }

  // set / replace → 粘贴循环
  while (true) {
    const pasted = await adapter.secret({
      message: t.get(["Commands", "/provider", "credential", "pasteMessage"], { label: slot.label }),
      allowEmpty: false,
    });
    if (pasted === undefined) {
      return { status: "skipped", apiKeyName: slot.apiKeyName, label: slot.label };
    }
    if (pasted.trim() === "") continue;
    setCredentialKey(slot, pasted.trim(), opts?.homeDir);
    return { status: "configured", source: "pasted", apiKeyName: slot.apiKeyName, label: slot.label };
  }
}
