import { describe, expect, it } from "vitest";

import { SystemError, ErrorCode, errorMessage } from "../../src/lib/errors.js";

describe("SystemError", () => {
  it("carries the enum code and keeps the message verbatim", () => {
    const error = new SystemError("start_line must be >= 1, got 0.", { code: ErrorCode.LineWindow });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SystemError);
    expect(error.code).toBe(ErrorCode.LineWindow);
    expect(error.code).toBe("LINE_WINDOW");
    expect(error.message).toBe("start_line must be >= 1, got 0.");
    expect(error.name).toBe("SystemError");
  });

  it("defaults to UNCLASSIFIED when no code is given", () => {
    const error = new SystemError("unexpected state");

    expect(error.code).toBe(ErrorCode.Unclassified);
    expect(error.code).toBe("UNCLASSIFIED");
    expect(error.message).toBe("unexpected state");
  });

  it("stores cause and leaves the message untouched", () => {
    const cause = new Error("socket hang up");
    const error = new SystemError("request failed", { code: ErrorCode.TurnIncomplete, cause });

    expect(error.cause).toBe(cause);
    expect(error.message).toBe("request failed");
    expect(error.code).toBe("TURN_INCOMPLETE");
  });

  it("keeps percent signs and placeholders literal", () => {
    const error = new SystemError("50%% of %s done", { code: ErrorCode.TurnIncomplete });

    expect(error.message).toBe("50%% of %s done");
  });

  it("survives throw and reports the code through instanceof", () => {
    let caught: unknown;
    try {
      throw new SystemError("waiting for approval", { code: ErrorCode.AskPending });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SystemError);
    expect((caught as SystemError).code).toBe("ASK_PENDING");
    expect((caught as SystemError).message).toBe("waiting for approval");
  });
  it("distinguishes failures by code, not by subclass", () => {
    const denied = new SystemError("denied", { code: ErrorCode.SafePath });
    const incomplete = new SystemError("incomplete", { code: ErrorCode.TurnIncomplete });

    expect(denied).toBeInstanceOf(SystemError);
    expect(incomplete).toBeInstanceOf(SystemError);
    expect(denied.code).toBe(ErrorCode.SafePath);
    expect(incomplete.code).toBe(ErrorCode.TurnIncomplete);
    expect(denied.details).toBeUndefined();
  });
});

describe("errorMessage", () => {
  it("returns the message of an Error", () => {
    expect(errorMessage(new Error("disk full"))).toBe("disk full");
    expect(errorMessage(new SystemError("coded", { code: ErrorCode.SafePath }))).toBe("coded");
  });

  it("stringifies non-Error values", () => {
    expect(errorMessage("plain text")).toBe("plain text");
    expect(errorMessage(42)).toBe("42");
    expect(errorMessage(null)).toBe("null");
    expect(errorMessage(undefined)).toBe("undefined");
    expect(errorMessage({ message: "not an error" })).toBe("[object Object]");
  });
});
