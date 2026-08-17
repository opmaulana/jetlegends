import { describe, expect, it } from "vitest";

import {
  assertTransition,
  canTransition,
  effectiveState,
  isClaimed,
  isCompilable,
  isRetryable,
  isServable,
  isTerminalFailure,
  isWorldTileState,
  WORLD_TILE_STATES
} from "../../src/world/semantic/WorldTileState";

describe("world tile state model", () => {
  it("recognises exactly the documented states", () => {
    expect(WORLD_TILE_STATES).toEqual([
      "UNKNOWN",
      "MISSING",
      "QUEUED",
      "BUILDING",
      "READY",
      "FAILED_RETRYABLE",
      "FAILED_PERMANENT",
      "UNSUPPORTED"
    ]);
    expect(isWorldTileState("READY")).toBe(true);
    expect(isWorldTileState("ready")).toBe(false);
    expect(isWorldTileState(undefined)).toBe(false);
  });

  it("treats MISSING as retryable and compilable, never as permanent absence", () => {
    // The central Phase 4.5 distinction: an uncompiled tile is not an empty one.
    expect(isRetryable("MISSING")).toBe(true);
    expect(isCompilable("MISSING")).toBe(true);
    expect(isTerminalFailure("MISSING")).toBe(false);
    expect(isServable("MISSING")).toBe(false);
  });

  it("only serves READY", () => {
    for (const state of WORLD_TILE_STATES) {
      expect(isServable(state)).toBe(state === "READY");
    }
  });

  it("never retries or recompiles terminal failures", () => {
    for (const state of ["FAILED_PERMANENT", "UNSUPPORTED"] as const) {
      expect(isTerminalFailure(state)).toBe(true);
      expect(isRetryable(state)).toBe(false);
      expect(isCompilable(state)).toBe(false);
    }
  });

  it("treats an in-flight claim as claimed so a second worker cannot duplicate it", () => {
    expect(isClaimed("QUEUED")).toBe(true);
    expect(isClaimed("BUILDING")).toBe(true);
    expect(isCompilable("QUEUED")).toBe(false);
    expect(isCompilable("BUILDING")).toBe(false);
  });

  it("reaches READY only from a build, never from a bare request", () => {
    expect(canTransition("BUILDING", "READY")).toBe(true);
    expect(canTransition("QUEUED", "READY")).toBe(false);
    expect(canTransition("MISSING", "BUILDING")).toBe(false);
    expect(() => assertTransition("QUEUED", "READY")).toThrow(/Illegal world tile transition/);
  });

  it("cannot leave a terminal state", () => {
    expect(canTransition("FAILED_PERMANENT", "QUEUED")).toBe(false);
    expect(canTransition("UNSUPPORTED", "MISSING")).toBe(false);
    // Idempotent writes remain legal.
    expect(canTransition("UNSUPPORTED", "UNSUPPORTED")).toBe(true);
  });

  it("expires an abandoned lease so a dead worker cannot leave a BUILDING zombie", () => {
    const record = { state: "BUILDING" as const, leaseUntil: 1_000, attempts: 1 };
    expect(effectiveState(record, 999)).toBe("BUILDING");
    expect(effectiveState(record, 1_000)).toBe("FAILED_RETRYABLE");
    expect(effectiveState(record, 5_000)).toBe("FAILED_RETRYABLE");
    expect(isCompilable(effectiveState(record, 5_000))).toBe(true);
  });

  it("leaves a leaseless record alone", () => {
    expect(effectiveState({ state: "READY" }, 10_000)).toBe("READY");
    expect(effectiveState({ state: "BUILDING" }, 10_000)).toBe("BUILDING");
  });
});
