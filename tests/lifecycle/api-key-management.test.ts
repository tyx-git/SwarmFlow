import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDotenvKey, setDotenvKey, unsetDotenvKey } from "../../src/config/dotenv.js";
import { resolveCredentialSlot, isCredentialConfigured, setCredentialKey, removeCredentialKey } from "../../src/config/credentials.js";
import { buildCredentialEndpointTree } from "../../src/models/picker/credential-tree.js";
import { hasProviderApiKey } from "../../src/models/selection.js";
import { Config } from "../../src/config/loader.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "swarmflow-key-test-"));
});

afterEach(() => {
  for (const key of ["SWARMFLOW_TEST_A", "SWARMFLOW_TEST_B", "OPENAI_API_KEY"]) {
    unsetDotenvKey(key, home);
  }
  rmSync(home, { recursive: true, force: true });
});

describe("dotenv unsetDotenvKey", () => {
  test("removes only the target line from the registry and the file", () => {
    setDotenvKey("SWARMFLOW_TEST_A", "aaa", home);
    setDotenvKey("SWARMFLOW_TEST_B", "bbb", home);
    expect(getDotenvKey("SWARMFLOW_TEST_A")).toBe("aaa");

    unsetDotenvKey("SWARMFLOW_TEST_A", home);

    expect(getDotenvKey("SWARMFLOW_TEST_A")).toBeUndefined();
    expect(getDotenvKey("SWARMFLOW_TEST_B")).toBe("bbb");
    const content = readFileSync(join(home, ".env"), "utf-8");
    expect(content).not.toContain("SWARMFLOW_TEST_A=");
    expect(content).toContain("SWARMFLOW_TEST_B=bbb");
  });

  test("no-op when the file is absent", () => {
    expect(() => unsetDotenvKey("NOPE", home)).not.toThrow();
    expect(existsSync(join(home, ".env"))).toBe(false);
  });
});

describe("resolveCredentialSlot", () => {
  test("api_key provider uses its derived .env key name", () => {
    const slot = resolveCredentialSlot("openai");
    expect(slot?.kind).toBe("api_key");
    expect(slot?.apiKeyName).toBe("OPENAI_API_KEY");
    expect(resolveCredentialSlot("deepseek")?.apiKeyName).toBe("DEEPSEEK_API_KEY");
  });

  test("oauth and local providers have no manageable key slot", () => {
    expect(resolveCredentialSlot("openai-codex")).toBeUndefined();
    expect(resolveCredentialSlot("ollama")).toBeUndefined();
  });

  test("unknown provider → custom slot with derived key name", () => {
    const slot = resolveCredentialSlot("my-llm", { label: "My LLM" });
    expect(slot?.kind).toBe("custom");
    expect(slot?.apiKeyName).toBe("MY_LLM_API_KEY");
    expect(slot?.label).toBe("My LLM");
  });
});

describe("set/remove credential key", () => {
  test("api_key slot round-trips through .env", () => {
    const slot = resolveCredentialSlot("openai")!;
    expect(isCredentialConfigured(slot)).toBe(false);

    setCredentialKey(slot, "sk-test-1234", home);
    expect(isCredentialConfigured(slot)).toBe(true);
    expect(getDotenvKey("OPENAI_API_KEY")).toBe("sk-test-1234");

    removeCredentialKey(slot, home);
    expect(isCredentialConfigured(slot)).toBe(false);
  });
});

describe("hasProviderApiKey", () => {
  test("custom base_url counts as configured without a .env key", () => {
    expect(hasProviderApiKey("my-llm", { custom: true, base_url: "http://localhost:1234/v1" })).toBe(true);
  });

  test("api_key provider without a key is not configured", () => {
    expect(hasProviderApiKey("openai")).toBe(false);
  });
});

describe("buildCredentialEndpointTree", () => {
  const session = { config: new Config({}) };

  test("keyed registry endpoints only by default; oauth/local excluded", () => {
    const tree = buildCredentialEndpointTree({ session });
    const ids = new Set(tree.map((n) => n.id));
    expect(ids.has("openai")).toBe(true);
    expect(ids.has("anthropic")).toBe(true);
    expect(ids.has("deepseek")).toBe(true);
    expect(ids.has("openai-codex")).toBe(false);
    expect(ids.has("ollama")).toBe(false);
  });

  test("includeOAuthAndLocal adds oauth + local leaves", () => {
    const tree = buildCredentialEndpointTree({ session }, { includeOAuthAndLocal: true });
    const ids = new Set(tree.map((n) => n.id));
    expect(ids.has("openai-codex")).toBe(true);
    expect(ids.has("ollama")).toBe(true);
  });
});
