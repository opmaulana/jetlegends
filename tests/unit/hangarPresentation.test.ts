import { describe, expect, it } from "vitest";
import {
  hangarCameraPose,
  isEmbeddedHangarAircraft,
  isHangarInteriorProps,
  standingIdleTime
} from "../../src/game/HangarPresentation";
import { Vector3 } from "three";

describe("hangar presentation", () => {
  it("keeps the cinematic camera inside one bounded interior view", () => {
    const samples = Array.from({ length: 1200 }, (_, index) =>
      hangarCameraPose(index / 60)
    );
    const xs = samples.map((sample) => sample.x);
    const ys = samples.map((sample) => sample.y);
    const zs = samples.map((sample) => sample.z);

    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(4.21);
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(0.33);
    expect(Math.max(...zs) - Math.min(...zs)).toBeLessThanOrEqual(1.31);
    expect(new Set(samples.map((sample) => sample.targetX))).toHaveLength(1);
    expect(new Set(samples.map((sample) => sample.targetY))).toHaveLength(1);
    expect(new Set(samples.map((sample) => sample.targetZ))).toHaveLength(1);
  });

  it("plays the rigged standing idle slowly and loops without time drift", () => {
    expect(standingIdleTime(0, 14.333)).toBe(0);
    expect(standingIdleTime(1, 14.333)).toBeCloseTo(0.62);
    expect(standingIdleTime(14.333 / 0.62, 14.333)).toBeCloseTo(0);
    expect(standingIdleTime(-1, 14.333)).toBe(0);
  });

  it("removes the embedded DA42 and prop layers while retaining the authored shell", () => {
    expect(isEmbeddedHangarAircraft(new Vector3(546, 351, 94))).toBe(true);
    expect(isEmbeddedHangarAircraft(new Vector3(547, 351, 101))).toBe(true);
    expect(isEmbeddedHangarAircraft(new Vector3(49, 96, 23))).toBe(true);
    expect(isEmbeddedHangarAircraft(new Vector3(277, 82, 23))).toBe(true);
    expect(isEmbeddedHangarAircraft(new Vector3(766, 1404, 243))).toBe(false);
    expect(isEmbeddedHangarAircraft(new Vector3(340, 1404, 220))).toBe(false);
    expect(isEmbeddedHangarAircraft(new Vector3(747, 1404, 22))).toBe(false);
    expect(isHangarInteriorProps(new Vector3(455, 1171, 76))).toBe(true);
    expect(isHangarInteriorProps(new Vector3(340, 1404, 220))).toBe(true);
    expect(isHangarInteriorProps(new Vector3(766, 1404, 243))).toBe(false);
  });
});
