/**
 * 思考历史沿三个独立维度追踪：
 *   1. 传输协议 (responses / messages / chat / gemini)
 *      —— 目标接口的线格式，决定请求体如何构造。
 *   2. 推理加密族 (openai / anthropic / gemini / none)
 *      —— 模型的思考是否经过签名/加密，以及由谁完成。
 *      决定明文重放策略：openai/anthropic/gemini 族的目标端会静默忽略
 *      明文 "thinking" 文本，因此必须省略；none 族才接受明文。
 *   3. 密封模式字符串（"responses"、"messages"、"gemini"）
 *      —— *密封载荷本身*使用何种线格式。
 *      同一厂商的不同端点也可能形状不同（OpenAI 的 chat 与 responses），
 *      因此模式与加密族必须分别匹配。密封载荷仅在声明相同模式字符串的
 *      端点之间往返。
 *
 * 目前只覆盖三类提供商：
 *   - OpenAI：chat（明文 reasoning_content）/ responses（encrypted_content）
 *   - Anthropic：messages（带 signature 的 thinking 块）
 *   - Gemini：gemini（functionCall 上的 thoughtSignature）
 *
 * 密封思考载荷的线格式标签。使用相同模式的两个提供商可以
 * 在彼此之间往返密封载荷。新模式默认为"与其他所有模式不兼容"
 * ——共享需要新提供商选择加入现有字符串之一。
 */

// 目标接口的线格式（决定请求体形状）
export type TransportProtocol = "responses" | "messages" | "chat" | "gemini";
// 思考载荷的信任域（谁签的名/加过密）
export type ThinkingEncryption = "openai" | "anthropic" | "gemini" | "none";

import { isSealedSchema, type SealedSchema } from "./schema.js";

export type ThinkingArtifact =
  // 无密封载荷：只有明文，可回放给任何接受明文的端点
  | {
    encryption: "none";
    plainReplayText: string;
  }
  // 加密族：载荷带签名/密文，只能回到同族且同线格式的端点
  | {
    encryption: "openai" | "anthropic" | "gemini";
    plainReplayText: string;
    sealedPayload: unknown | null;
    sealedSchema: SealedSchema | null;
  };

// 发送决策：sealed=原样回传载荷；plain=回放明文；omit=不带推理
export type ThinkingTransmission =
  | { kind: "sealed"; artifact: ThinkingArtifact; payload: unknown }
  | { kind: "plain"; artifact: ThinkingArtifact; plainReplayText: string }
  | { kind: "omit"; artifact: ThinkingArtifact };

export function createThinkingArtifact(
  encryption: ThinkingEncryption,
  plainReplayText: string,
  sealedPayload?: unknown,
  sealedSchema?: SealedSchema | null,
): ThinkingArtifact {
  const trimmed = plainReplayText.trim();
  // none 族不写密封字段；加密族把未提供的载荷/schema 统一归一为 null
  if (encryption === "none") {
    return {
      encryption,
      plainReplayText: trimmed,
    };
  }
  return {
    encryption,
    plainReplayText: trimmed,
    sealedPayload: sealedPayload ?? null,
    sealedSchema: sealedSchema ?? null,
  };
}

// 仅加密族可能有载荷；payload 为 null 表示"有该族但没捕获到密封内容"
function hasSealedPayload(
  artifact: ThinkingArtifact,
): artifact is Extract<ThinkingArtifact, { sealedPayload: unknown | null }> {
  return artifact.encryption !== "none" && artifact.sealedPayload !== null;
}

export function isThinkingArtifact(value: unknown): value is ThinkingArtifact {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  const encryption = raw["encryption"];
  const plainReplayText = raw["plainReplayText"];
  if (
    (encryption !== "openai" &&
      encryption !== "anthropic" &&
      encryption !== "gemini" &&
      encryption !== "none") ||
    typeof plainReplayText !== "string"
  ) {
    return false;
  }
  if (encryption === "none") {
    // none 产物一旦出现 sealedPayload 键就视为脏数据
    return !("sealedPayload" in raw);
  }
  // 加密产物要求 sealedPayload 存在（可为 null）；sealedSchema 允许缺失（旧产物）
  return "sealedPayload" in raw;
}

/** 校验并归一化持久化/外部输入；无法修复的返回 null。 */
export function normalizeThinkingArtifact(value: unknown): ThinkingArtifact | null {
  if (!isThinkingArtifact(value)) return null;
  const raw = value as unknown as Record<string, unknown>;
  const encryption = raw["encryption"] as ThinkingEncryption;
  const text = raw["plainReplayText"] as string;
  if (encryption === "none") {
    return createThinkingArtifact("none", text);
  }
  // 未知线格式按未声明处理，避免把拼错的 schema 当合法值回传
  const sealedSchema = isSealedSchema(raw["sealedSchema"]) ? raw["sealedSchema"] : null;
  return createThinkingArtifact(encryption, text, raw["sealedPayload"], sealedSchema);
}

export function resolveMessageThinkingArtifact(
  message: Record<string, unknown>,
): ThinkingArtifact | null {
  // 只认显式追踪的 _thinking_artifact；旧 _reasoning_state 不再按形状推断
  return normalizeThinkingArtifact(message["_thinking_artifact"]);
}

/**
 * 决定向目标提供商发送何种推理载荷。
 *
 *   1. 仅当以下三者全部匹配时才发送密封载荷：
 *        - 产物携带密封载荷
 *        - artifact.sealedSchema === 目标接受的模式（线格式）
 *        - artifact.encryption === 目标的加密族（信任域）
 *      两个门控是独立的：同一厂商的不同端点也可能形状不同（OpenAI 的
 *      chat 与 responses），因此模式不匹配就不回传；反之，即使模式相同，
 *      签名只能回到签发它的信任域。
 *   2. 否则，如果目标接受明文思考（encryption === "none"），
 *      重放 plainReplayText。
 *   3. 否则，省略（加密族目标如 OpenAI / Anthropic / Gemini
 *      会静默丢弃明文思考，发送只会浪费 token）。
 */
export function selectThinkingTransmission(
  artifact: ThinkingArtifact | null | undefined,
  targetEncryption: ThinkingEncryption,
  targetSealedSchema: SealedSchema | null = null,
): ThinkingTransmission | null {
  if (!artifact) return null;

  const replayText = artifact.plainReplayText.trim();

  // 四条件同时成立才回传：目标声明线格式、产物有载荷、线格式相等、信任域相等
  if (
    targetSealedSchema &&
    hasSealedPayload(artifact) &&
    artifact.sealedSchema === targetSealedSchema &&
    artifact.encryption === targetEncryption
  ) {
    return {
      kind: "sealed",
      artifact,
      payload: artifact.sealedPayload,
    };
  }

  // 加密族目标会忽略明文，所以只有 none 族才走这里
  if (targetEncryption === "none" && replayText) {
    return {
      kind: "plain",
      artifact,
      plainReplayText: replayText,
    };
  }

  return {
    kind: "omit",
    artifact,
  };
}

/** 构造 Anthropic 明文 thinking 块（无 signature）；只应发给接受明文的目标。 */
export function buildAnthropicPlainThinkingPayload(
  plainReplayText: string,
): Record<string, unknown>[] {
  const trimmed = plainReplayText.trim();
  if (!trimmed) return [];
  return [{
    type: "thinking",
    thinking: trimmed,
  }];
}
