/**
 * Characterisation tests for the wake/drain gate split (#4).
 *
 * `wake: false` means "do not start a turn on my own". The turn-start gate must
 * honour that even when auto-resume is triggered from outside, while the drain
 * gate (inside a running turn) still injects the ride-along message in arrival
 * order.
 */

import { describe, expect, it } from "vitest";

import { makeScriptedSession, waitFor, type SessionHarness } from "../helpers/session-harness.js";

/** Deliver a ride-along notice: it must never start a turn by itself. */
function deliverPassive(h: SessionHarness, content: string) {
  return h.session._deliverMessage({
    type: "system_notice",
    sender: "system",
    content,
    timestamp: Date.now(),
    wake: false,
    tuiVisible: false,
  });
}

function deliverWaking(h: SessionHarness, content: string) {
  return h.session._deliverMessage({
    type: "peer_message",
    sender: "w1",
    content,
    timestamp: Date.now(),
  });
}

function userMessageTexts(h: SessionHarness): string[] {
  return h.session.log
    .filter((entry) => entry.type === "user_message")
    .map((entry) => String(entry.content));
}

describe("inbox wake gates", () => {
  it("does not run a turn when a manual resume finds only ride-along messages", async () => {
    const h = makeScriptedSession();
    try {
      expect(deliverPassive(h, "passive notice").accepted).toBe(true);
      expect(h.internals._inbox).toHaveLength(1);
      expect(h.internals._autoResumeScheduled).toBe(false);

      await h.internals._autoResumeFromIdle();

      expect(h.provider.callCount).toBe(0);
      expect(h.internals._inbox).toHaveLength(1);
      expect(userMessageTexts(h)).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it("drains the ride-along backlog in arrival order once a waking message arrives", async () => {
    const h = makeScriptedSession({ rounds: [{ text: "ack" }] });
    try {
      expect(deliverPassive(h, "passive notice").accepted).toBe(true);
      expect(deliverWaking(h, "wake me").accepted).toBe(true);
      expect(h.internals._autoResumeScheduled).toBe(true);

      await waitFor(() => h.provider.callCount === 1, 5_000);
      await h.session.waitForTurnComplete();

      expect(h.internals._inbox).toHaveLength(0);
      const texts = userMessageTexts(h);
      const passiveIndex = texts.findIndex((text) => text.includes("passive notice"));
      const wakingIndex = texts.findIndex((text) => text.includes("wake me"));
      expect(passiveIndex).toBeGreaterThanOrEqual(0);
      expect(wakingIndex).toBeGreaterThan(passiveIndex);
      expect(h.provider.sawUserText("passive notice")).toBe(true);
      expect(h.provider.sawUserText("wake me")).toBe(true);
    } finally {
      h.dispose();
    }
  });
});
