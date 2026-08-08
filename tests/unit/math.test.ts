import { describe, expect, it } from "vitest";
import { angleDifference, clamp, formatTime, scoreRace, wrap } from "../../src/utils/math";

describe("math utilities", () => {
  it("clamps values inside a range", () => {
    expect(clamp(12, 0, 10)).toBe(10);
    expect(clamp(-2, 0, 10)).toBe(0);
    expect(clamp(5, 0, 10)).toBe(5);
  });

  it("wraps positions for the looping world", () => {
    expect(wrap(12, -10, 10)).toBeCloseTo(-8);
    expect(wrap(-12, -10, 10)).toBeCloseTo(8);
  });

  it("calculates the shortest angle difference", () => {
    expect(angleDifference(0, Math.PI)).toBeCloseTo(-Math.PI);
    expect(angleDifference(Math.PI - 0.1, -Math.PI + 0.1)).toBeCloseTo(0.2);
  });

  it("formats race timers", () => {
    expect(formatTime(75.42)).toBe("1:15.42");
  });

  it("rewards clean race completion", () => {
    expect(scoreRace(100, 10, 10)).toBeGreaterThan(scoreRace(200, 8, 10));
  });
});
