import { afterEach, describe, expect, it, vi } from "vitest";

import { testEndpoint } from "../../src/commands/provider/endpoint.js";

const t = {
  language: "zh",
  get: (_key: string[], params?: Record<string, unknown>) => String(params?.message ?? "detail"),
} as never;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("testEndpoint", () => {
  it("clears the probe timer when fetch rejects", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));

    const result = await testEndpoint("http://127.0.0.1:1/v1", "sk-test", "openai-chat", t);

    expect(result.ok).toBe(false);
    expect(result.detail).toBe("boom");
    expect(vi.getTimerCount()).toBe(0);
  });
});
