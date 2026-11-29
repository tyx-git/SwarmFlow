import { describe, expect, it } from "vitest";

import { addLineNumbers, formatNumberedLine } from "../../src/tools/share/linenum.js";

describe("addLineNumbers", () => {
  it("numbers a short range with single-digit width", () => {
    expect(addLineNumbers(["a", "b", "c"], 1)).toEqual(["1| a", "2| b", "3| c"]);
  });

  it("widens the prefix when the last line number grows to two digits", () => {
    expect(addLineNumbers(["a", "b", "c"], 9)).toEqual([" 9| a", "10| b", "11| c"]);
  });

  it("keeps original whitespace and numbers empty lines", () => {
    expect(addLineNumbers(["  已含空格", ""], 5)).toEqual(["5|   已含空格", "6| "]);
  });

  it("returns an empty array for no lines", () => {
    expect(addLineNumbers([], 1)).toEqual([]);
  });

  it("does not mutate the input array", () => {
    const input = ["a", "b"];
    const snapshot = [...input];
    addLineNumbers(input, 3);
    expect(input).toEqual(snapshot);
  });

  it("is safe under concurrent calls with different start lines", async () => {
    const results = await Promise.all(
      Array.from({ length: 64 }, (_, index) => Promise.resolve(addLineNumbers(["x", "y"], index + 1))),
    );
    for (let index = 0; index < results.length; index += 1) {
      expect(results[index]).toEqual(addLineNumbers(["x", "y"], index + 1));
    }
  });

  it("formats a single line with the requested width", () => {
    expect(formatNumberedLine(7, "x", 3)).toBe("  7| x");
  });
});
