import { describe, expect, it } from "vitest";

import { truncateLine, truncateMiddle } from "../../src/tools/share/outlimit.js";

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("truncateMiddle", () => {
  it("leaves short text untouched", () => {
    expect(truncateMiddle("hello", 10)).toBe("hello");
    expect(truncateMiddle("hello", 5)).toBe("hello");
  });

  it("returns an empty string for non-positive limits", () => {
    expect(truncateMiddle("hello", 0)).toBe("");
    expect(truncateMiddle("hello", -3)).toBe("");
  });

  it("keeps head and tail and reports the omitted count", () => {
    const text = "a".repeat(1000);
    const result = truncateMiddle(text, 100);
    expect(result.startsWith("a".repeat(50))).toBe(true);
    expect(result.endsWith("a".repeat(50))).toBe(true);
    expect(result).toContain("[truncated 900 chars]");
  });

  it("counts omitted characters from the actual head/tail lengths", () => {
    const result = truncateMiddle("x".repeat(101), 51);
    expect(result).toContain("[truncated 51 chars]");
    // limit=51 是奇数：头尾各 25 个字符，保留 50 个，其余 51 个被省略。
    expect(result.length).toBe(50 + "\n\n... [truncated 51 chars] ...\n\n".length);
  });

  it("never splits a surrogate pair", () => {
    const text = "😀".repeat(10);
    for (const limit of [5, 6, 7, 10, 33, 40, 41, 50]) {
      expect(hasLoneSurrogate(truncateMiddle(text, limit))).toBe(false);
    }
  });

  it("hard-cuts when the limit is smaller than the marker", () => {
    expect(truncateMiddle("x".repeat(100), 5)).toBe("xxxxx");
  });
});

describe("truncateLine", () => {
  it("leaves short lines untouched", () => {
    expect(truncateLine("hello", 10)).toBe("hello");
    expect(truncateLine("hello", 5)).toBe("hello");
  });

  it("returns an empty string for non-positive limits", () => {
    expect(truncateLine("abc", 0)).toBe("");
    expect(truncateLine("abc", -1)).toBe("");
  });

  it("appends the truncation marker", () => {
    expect(truncateLine("abcdefghijklmnop", 10)).toBe(
      "abcdefghij—(line truncated at 10 chars)",
    );
  });

  it("keeps surrogate pairs intact when cutting", () => {
    expect(truncateLine("😀😀😀", 3)).toBe("😀—(line truncated at 3 chars)");
  });
});
