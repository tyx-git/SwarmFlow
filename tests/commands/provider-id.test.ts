import { describe, expect, it } from "vitest";

import { resolveUniqueProviderId, slugifyProviderId } from "../../src/commands/provider/endpoint.js";
import { providerApiKeyName } from "../../src/providers/provider-specs.js";

describe("provider id derivation", () => {
  it("keeps Chinese names instead of collapsing to custom", () => {
    expect(slugifyProviderId("我的供应商")).toBe("我的供应商");
    expect(slugifyProviderId("我的 中转")).toBe("我的-中转");
    expect(slugifyProviderId("OpenAI 兼容")).toBe("openai-兼容");
  });

  it("keeps the ASCII normalization unchanged", () => {
    expect(slugifyProviderId("  My LLM  ")).toBe("my-llm");
    expect(slugifyProviderId("JuCode")).toBe("jucode");
    expect(slugifyProviderId("a---b")).toBe("a-b");
  });

  it("falls back to custom only when no letter or digit remains", () => {
    expect(slugifyProviderId("!!!")).toBe("custom");
    expect(slugifyProviderId("   ")).toBe("custom");
    expect(slugifyProviderId("中文🙂")).toBe("中文");
  });

  it("suffixes duplicate ids with _2 upward", () => {
    const taken = new Set<string>();
    expect(resolveUniqueProviderId("custom", (id) => taken.has(id))).toBe("custom");
    taken.add("custom");
    expect(resolveUniqueProviderId("custom", (id) => taken.has(id))).toBe("custom_2");
    taken.add("custom_2");
    expect(resolveUniqueProviderId("custom", (id) => taken.has(id))).toBe("custom_3");
  });

  it("suffixes duplicate valid names too", () => {
    expect(resolveUniqueProviderId("我的供应商", (id) => id === "我的供应商")).toBe("我的供应商_2");
  });
});

describe("provider api key names", () => {
  it("derives a stable key name for ASCII ids", () => {
    expect(providerApiKeyName("my-llm")).toBe("MY_LLM_API_KEY");
    expect(providerApiKeyName("test-relay")).toBe("TEST_RELAY_API_KEY");
  });

  it("does not collide for different Chinese provider ids", () => {
    const a = providerApiKeyName("我的供应商");
    const b = providerApiKeyName("另一个供应商");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Z0-9_]+$/);
    expect(b).toMatch(/^[A-Z0-9_]+$/);
    expect(a.endsWith("_API_KEY")).toBe(true);
    expect(b.endsWith("_API_KEY")).toBe(true);
  });
});
