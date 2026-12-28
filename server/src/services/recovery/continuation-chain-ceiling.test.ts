import { describe, expect, it } from "vitest";
import {
  AUTOMATIC_CONTINUATION_CHAIN_CEILING,
  AUTOMATIC_CONTINUATION_CHAIN_WINDOW_MS,
  evaluateAutomaticContinuationCeiling,
} from "./continuation-chain-ceiling.js";

const MINUTE = 60_000;
const now = new Date("2026-12-27T12:00:00.000Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * MINUTE);
// The production loop (#197): a restored continuation every 15-40 minutes.
const loop = [ago(120), ago(90), ago(55), ago(20)];

describe("automatic continuation ceiling (#197)", () => {
  it("engages once the agent's failed chain resets reach the ceiling inside the window", () => {
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop.slice(-2), progress: [], humanAt: null }))
      .toMatchObject({ engaged: false, failedResets: 2 });
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop.slice(-AUTOMATIC_CONTINUATION_CHAIN_CEILING), progress: [], humanAt: null }))
      .toMatchObject({ engaged: true, failedResets: 3 });
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop, progress: [], humanAt: null }))
      .toMatchObject({ engaged: true, failedResets: 4 });
  });

  it("ignores resets older than the window", () => {
    const old = new Date(now.getTime() - AUTOMATIC_CONTINUATION_CHAIN_WINDOW_MS - MINUTE);
    expect(evaluateAutomaticContinuationCeiling({ now, resets: [old, ago(55), ago(20)], progress: [], humanAt: null }))
      .toMatchObject({ engaged: false, failedResets: 2 });
  });

  it("fresh human activity (comment, retry or agent config change) starts the count again", () => {
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop, progress: [], humanAt: ago(30) }))
      .toMatchObject({ engaged: false, failedResets: 1 });
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop, progress: [], humanAt: ago(5) }))
      .toMatchObject({ engaged: false, failedResets: 0 });
  });

  it("a chain with issue progress breaks the streak", () => {
    // Progress in the chain the latest reset followed: that reset is not a failed chain.
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop, progress: [ago(40)], humanAt: null }))
      .toMatchObject({ engaged: false, failedResets: 0 });
    // Progress in the chain that is ending now: nothing counts.
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop, progress: [ago(10)], humanAt: null }))
      .toMatchObject({ engaged: false, failedResets: 0 });
    // Progress long before only bounds the streak to the resets after it.
    expect(evaluateAutomaticContinuationCeiling({ now, resets: loop, progress: [ago(130)], humanAt: null }))
      .toMatchObject({ engaged: true, failedResets: 3 });
  });

  it("no earlier reset never engages", () => {
    expect(evaluateAutomaticContinuationCeiling({ now, resets: [], progress: [], humanAt: null }))
      .toMatchObject({ engaged: false, failedResets: 0 });
  });
});
