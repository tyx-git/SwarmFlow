/**
 * 提供者连接元数据的静态数据来源。
 *
 * *schema* 和 *validator* 位于此处（代码，随版本发布）。
 * 用户模型列表位于 settings.json；此注册表只包含认证、默认 URL、
 * provider 实现类型和协议默认值。
 */

import factoryProvidersRaw from "../../assets/model-registry/providers.json" with { type: "json" };
import {
  type SealedSchema,
  type ThinkingEncryption,
  type TransportProtocol,
} from "../thinking/artifact.js";

export const PROVIDER_REGISTRY_SCHEMA_VERSION = 1;

/** 处理此提供者的具体提供者类（注册表调度，数据驱动） */
export type ProviderClassKind =
  | "anthropic"
  | "openai-responses"
  | "openai-chat"
  | "deepseek-anthropic";

const PROVIDER_CLASS_KINDS: ReadonlySet<string> = new Set<ProviderClassKind>([
  "anthropic", "openai-responses", "openai-chat", "deepseek-anthropic",
]);

/** 提供者 API 凭据的来源方式。一个辨别答案，不是一堆可选值。 */
export type CredentialSpec =
  | { kind: "env"; envVar: string }
  | { kind: "managed"; internalEnvVar: string; externalEnvVars: readonly string[] }
  | { kind: "oauth"; flow: "openai-codex"; envVar: string }
  | { kind: "local"; envVar: string };

/**
 * 线轴默认值。具体值固定轴；null 表示该提供者不产生密封载荷。
 */
export interface WireDefaults {
  transportProtocol: TransportProtocol;
  thinkingEncryption: ThinkingEncryption;
  sealedSchema: SealedSchema | null;
}

/** 三级 picker 分组（区域/计划族） */
export interface ProviderGroup {
  id: string;
  label: string;
  subLabel: string;
}

export interface ProviderSpec {
  id: string;
  /** 用于 init / 错误消息的完整名称，如 "Anthropic (Claude)"。 */
  name: string;
  /** 品牌键/标签（BRAND_LABEL_OVERRIDES）。 */
  brand: string;
  /** Picker 提供者节点标签（PROVIDER_LABEL_OVERRIDES）。默认从 name 派生。 */
  providerLabel?: string;
  credential: CredentialSpec;
  defaultBaseUrl?: string;
  providerClass: ProviderClassKind;
  wire: WireDefaults;
  group?: ProviderGroup;
  localServer?: boolean;
}

export interface RawProviderRegistry {
  schemaVersion: number;
  providers: ProviderSpec[];
}

/** 凭据从中获取密钥的环境变量（managed → 内部槽）。 */
export function credentialEnvVar(c: CredentialSpec): string {
  switch (c.kind) {
    case "env": return c.envVar;
    case "managed": return c.internalEnvVar;
    case "oauth": return c.envVar;
    case "local": return c.envVar;
  }
}

/**
 * 验证原始提供者注册表并返回其 ProviderSpec[]。
 */
export function loadProviderSpecs(raw: unknown): ProviderSpec[] {
  const problems: string[] = [];
  const reg = raw as RawProviderRegistry;

  if (!reg || typeof reg !== "object" || !Array.isArray(reg.providers)) {
    throw new Error("provider registry: expected { schemaVersion, providers: [...] }");
  }
  if (reg.schemaVersion !== PROVIDER_REGISTRY_SCHEMA_VERSION) {
    problems.push(`schemaVersion ${reg.schemaVersion} != expected ${PROVIDER_REGISTRY_SCHEMA_VERSION}`);
  }

  const seenProviderIds = new Set<string>();
  for (const [i, p] of reg.providers.entries()) {
    const where = `providers[${i}]${p?.id ? ` (${p.id})` : ""}`;
    if (!p || typeof p !== "object") {
      problems.push(`${where}: not an object`);
      continue;
    }
    if (typeof p.id !== "string" || p.id.trim() === "") problems.push(`${where}: missing/empty id`);
    else if (seenProviderIds.has(p.id)) problems.push(`${where}: duplicate provider id`);
    else seenProviderIds.add(p.id);

    if (typeof p.name !== "string" || p.name.trim() === "") problems.push(`${where}: missing name`);
    if (typeof p.brand !== "string" || p.brand.trim() === "") problems.push(`${where}: missing brand`);
    if (!PROVIDER_CLASS_KINDS.has(p.providerClass)) {
      problems.push(`${where}: unknown providerClass '${p.providerClass}'`);
    }
    if (!p.credential || typeof p.credential !== "object") {
      problems.push(`${where}: missing credential`);
    }
    if (!p.wire || typeof p.wire !== "object") problems.push(`${where}: missing wire`);
  }

  if (problems.length > 0) {
    throw new Error(`provider registry invalid:\n  - ${problems.join("\n  - ")}`);
  }
  return reg.providers;
}

// ------------------------------------------------------------------
// 工厂提供者默认值（打包）
// ------------------------------------------------------------------

/** 打包的连接元数据；模型目录由用户配置或官方登录发现提供。 */
export const FACTORY_PROVIDER_SPECS: ProviderSpec[] = loadProviderSpecs(factoryProvidersRaw);
