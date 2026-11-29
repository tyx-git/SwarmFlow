import { describe, expect, it } from "vitest";

import { FACTORY_PROVIDER_SPECS, providerApiKeyName } from "../../src/providers/provider-specs.js";
import { PROVIDER_PRESETS } from "../../src/providers/presets.js";

describe("provider metadata", () => {
  it("contains connection metadata but no packaged model catalog", () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThan(0);
    for (const preset of PROVIDER_PRESETS) {
      expect(preset.id).toBeTruthy();
      expect(preset.name).toBeTruthy();
      expect(Object.prototype.hasOwnProperty.call(preset, "models")).toBe(false);
    }
  });

  it("models credentials as api_key / oauth / local without environment names", () => {
    const byId = new Map(FACTORY_PROVIDER_SPECS.map((spec) => [spec.id, spec]));
    expect(byId.get("deepseek")?.credential).toEqual({ kind: "api_key" });
    expect(byId.get("openai-codex")?.credential).toEqual({ kind: "oauth", flow: "openai-codex" });
    expect(byId.get("ollama")?.credential).toEqual({ kind: "local" });
    expect(providerApiKeyName("deepseek")).toBe("DEEPSEEK_API_KEY");
    expect(providerApiKeyName("openai")).toBe("OPENAI_API_KEY");
  });
});
