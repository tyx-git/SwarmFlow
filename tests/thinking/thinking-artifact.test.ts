import { describe, expect, it } from "vitest";

import {
  createThinkingArtifact,
  effectiveSealedSchema,
  effectiveThinkingEncryption,
  effectiveTransportProtocol,
  inferThinkingArtifact,
  resolveSealedSchema,
  SEALED_SCHEMA_ANTHROPIC_MESSAGES,
  SEALED_SCHEMA_OPENAI_RESPONSES,
  selectThinkingTransmission,
} from "../../src/thinking/artifact.js";

describe("thinking artifact selection", () => {
  it("sends sealed only when both encryption family and sealed schema match", () => {
    const openai = createThinkingArtifact(
      "openai",
      "openai summary",
      [{ type: "reasoning", encrypted_content: "enc" }],
      SEALED_SCHEMA_OPENAI_RESPONSES,
    );
    const anthropic = createThinkingArtifact(
      "anthropic",
      "anthropic summary",
      [{ type: "thinking", thinking: "hidden", signature: "sig" }],
      SEALED_SCHEMA_ANTHROPIC_MESSAGES,
    );

    // Matching family + schema → sealed
    expect(
      selectThinkingTransmission(openai, "openai", SEALED_SCHEMA_OPENAI_RESPONSES)?.kind,
    ).toBe("sealed");
    expect(
      selectThinkingTransmission(anthropic, "anthropic", SEALED_SCHEMA_ANTHROPIC_MESSAGES)?.kind,
    ).toBe("sealed");

    // Cross-family → omit even when target accepts sealed of its own kind
    expect(
      selectThinkingTransmission(openai, "anthropic", SEALED_SCHEMA_ANTHROPIC_MESSAGES)?.kind,
    ).toBe("omit");
    expect(
      selectThinkingTransmission(anthropic, "openai", SEALED_SCHEMA_OPENAI_RESPONSES)?.kind,
    ).toBe("omit");

    // Plain target → plain replay regardless of family
    expect(selectThinkingTransmission(openai, "none", null)?.kind).toBe("plain");
    expect(selectThinkingTransmission(anthropic, "none", null)?.kind).toBe("plain");
  });

  it("omits sealed when target schema differs from artifact schema", () => {
    // Same encryption family, different wire-format schema: the sealed payload
    // cannot be replayed into the target even though the family matches.
    const foreignSchema = createThinkingArtifact(
      "openai",
      "summary",
      [{ type: "reasoning.encrypted", data: "opaque-blob" }],
      "vendor-specific-reasoning-details",
    );

    expect(
      selectThinkingTransmission(foreignSchema, "openai", SEALED_SCHEMA_OPENAI_RESPONSES)?.kind,
    ).toBe("omit");

    // Same schema still round-trips.
    expect(
      selectThinkingTransmission(foreignSchema, "openai", "vendor-specific-reasoning-details")?.kind,
    ).toBe("sealed");
  });

  it("allows sealed round-trip between providers that explicitly share a schema", () => {
    const artifact = createThinkingArtifact(
      "anthropic",
      "summary",
      [{ type: "thinking", thinking: "...", signature: "sig" }],
      SEALED_SCHEMA_ANTHROPIC_MESSAGES,
    );

    const selected = selectThinkingTransmission(
      artifact,
      "anthropic",
      SEALED_SCHEMA_ANTHROPIC_MESSAGES,
    );
    expect(selected?.kind).toBe("sealed");
  });

  it("replays plain text only when targeting non-encrypted models", () => {
    const openai = createThinkingArtifact(
      "openai",
      "openai summary",
      [{ type: "reasoning", encrypted_content: "enc" }],
      SEALED_SCHEMA_OPENAI_RESPONSES,
    );
    const anthropic = createThinkingArtifact(
      "anthropic",
      "anthropic summary",
      [{ type: "thinking", thinking: "hidden", signature: "sig" }],
      SEALED_SCHEMA_ANTHROPIC_MESSAGES,
    );
    const plain = createThinkingArtifact("none", "plain summary");

    expect(selectThinkingTransmission(openai, "none", null)?.kind).toBe("plain");
    expect(selectThinkingTransmission(anthropic, "none", null)?.kind).toBe("plain");
    expect(selectThinkingTransmission(plain, "openai", SEALED_SCHEMA_OPENAI_RESPONSES)?.kind).toBe("omit");
    expect(selectThinkingTransmission(plain, "anthropic", SEALED_SCHEMA_ANTHROPIC_MESSAGES)?.kind).toBe("omit");
    expect(selectThinkingTransmission(plain, "none", null)?.kind).toBe("plain");
  });

  it("omits encrypted-family replay when the matching sealed payload is missing", () => {
    const artifact = createThinkingArtifact(
      "openai",
      "summary only",
      undefined,
      SEALED_SCHEMA_OPENAI_RESPONSES,
    );
    const selected = selectThinkingTransmission(artifact, "openai", SEALED_SCHEMA_OPENAI_RESPONSES);
    expect(selected?.kind).toBe("omit");
  });

  it("never treats non-encrypted artifacts as sealed even if a caller passes payload", () => {
    const artifact = createThinkingArtifact("none", "plain replay", [{ type: "legacy" }]);
    const selected = selectThinkingTransmission(artifact, "none", null);
    expect(selected?.kind).toBe("plain");
    // sealedPayload should not even exist on encryption=none artifacts
    expect("sealedPayload" in artifact).toBe(false);
  });
});

describe("transport and encryption classification", () => {
  it("keeps protocol, encryption, and sealed schema independent", () => {
    // Anthropic direct: Anthropic transport, Anthropic encryption, messages schema.
    expect(effectiveTransportProtocol({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    })).toBe("anthropic");
    expect(effectiveThinkingEncryption({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    })).toBe("anthropic");
    expect(effectiveSealedSchema({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    })).toBe(SEALED_SCHEMA_ANTHROPIC_MESSAGES);

    // OpenAI direct + Codex share Responses transport, OpenAI encryption and schema.
    expect(effectiveTransportProtocol({
      provider: "openai",
      model: "gpt-5.4",
    })).toBe("responses");
    expect(effectiveThinkingEncryption({
      provider: "openai",
      model: "gpt-5.4",
    })).toBe("openai");
    expect(effectiveSealedSchema({
      provider: "openai",
      model: "gpt-5.4",
    })).toBe(SEALED_SCHEMA_OPENAI_RESPONSES);

    expect(resolveSealedSchema("openai", "gpt-5.4")).toBe(SEALED_SCHEMA_OPENAI_RESPONSES);
    expect(resolveSealedSchema("openai-codex", "gpt-5.2-codex")).toBe(SEALED_SCHEMA_OPENAI_RESPONSES);

    // DeepSeek uses an Anthropic-compatible transport but never emits sealed payloads.
    expect(effectiveTransportProtocol({
      provider: "deepseek",
      model: "deepseek-reasoner",
    })).toBe("anthropic");
    expect(effectiveThinkingEncryption({
      provider: "deepseek",
      model: "deepseek-reasoner",
    })).toBe("none");
    expect(effectiveSealedSchema({
      provider: "deepseek",
      model: "deepseek-reasoner",
    })).toBeNull();
    expect(resolveSealedSchema("deepseek", "deepseek-reasoner")).toBeNull();

    // Unknown / custom providers fall back to chat with no encryption.
    expect(effectiveTransportProtocol({
      provider: "custom",
      model: "some-model",
    })).toBe("chat");
    expect(effectiveThinkingEncryption({
      provider: "custom",
      model: "some-model",
    })).toBe("none");
    expect(effectiveSealedSchema({
      provider: "custom",
      model: "some-model",
    })).toBeNull();
  });
});

describe("legacy reasoning state inference", () => {
  it("falls through to Anthropic Messages inference for raw thinking-block arrays", () => {
    const blocks = [{ type: "thinking", thinking: "...", signature: "sig" }];
    const artifact = inferThinkingArtifact("plain", blocks);
    expect(artifact).not.toBeNull();
    expect(artifact!.encryption).toBe("anthropic");
    if (artifact!.encryption !== "none") {
      expect(artifact!.sealedSchema).toBe(SEALED_SCHEMA_ANTHROPIC_MESSAGES);
    }
  });

  it("falls through to OpenAI Responses inference for raw reasoning-item arrays", () => {
    const items = [{ type: "reasoning", encrypted_content: "..." }];
    const artifact = inferThinkingArtifact("plain", items);
    expect(artifact).not.toBeNull();
    expect(artifact!.encryption).toBe("openai");
    if (artifact!.encryption !== "none") {
      expect(artifact!.sealedSchema).toBe(SEALED_SCHEMA_OPENAI_RESPONSES);
    }
  });
});
