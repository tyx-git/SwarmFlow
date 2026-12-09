import { describe, expect, it } from "vitest";
import { deriveVersion } from "../../scripts/version.mjs";

describe("deriveVersion", () => {
  it("用提交数作为补丁位，保留 package.json 的 major.minor", () => {
    expect(deriveVersion("0.4.26", 45)).toBe("0.4.45");
    expect(deriveVersion("1.2.3", 7)).toBe("1.2.7");
  });

  it("拒绝非 X.Y.Z 的 package.json version", () => {
    expect(() => deriveVersion("0.4", 1)).toThrow("package.json 的 version 不是 X.Y.Z：0.4");
  });

  it("拒绝无效提交数", () => {
    expect(() => deriveVersion("0.4.26", 0)).toThrow("提交数无效：0");
    expect(() => deriveVersion("0.4.26", 1.5)).toThrow("提交数无效：1.5");
  });
});
