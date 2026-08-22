import { Cartesian3, Ellipsoid, Matrix4, Transforms } from "cesium";
import { describe, expect, it } from "vitest";

import {
  WORLD_RELEVANCE_BANDS,
  WorldRelevanceField,
  type WorldRelevanceBounds,
  type WorldRelevanceViewState
} from "../../src/world/relevance";

const LATITUDE = 51.5;
const LONGITUDE = -0.2;

function worldVector(frame: Matrix4, east: number, north: number, up: number): Cartesian3 {
  return Cartesian3.normalize(
    Matrix4.multiplyByPointAsVector(frame, new Cartesian3(east, north, up), new Cartesian3()),
    new Cartesian3()
  );
}

function view(
  altitudeMeters: number,
  options: { pitch?: number; bank?: number; speed?: number } = {}
): WorldRelevanceViewState {
  const position = Cartesian3.fromDegrees(LONGITUDE, LATITUDE, altitudeMeters);
  const frame = Transforms.eastNorthUpToFixedFrame(
    Cartesian3.fromDegrees(LONGITUDE, LATITUDE),
    Ellipsoid.WGS84
  );
  const pitch = options.pitch ?? -35;
  const pitchRadians = (pitch * Math.PI) / 180;
  const direction = worldVector(frame, 0, Math.cos(pitchRadians), Math.sin(pitchRadians));
  const right = worldVector(frame, 1, 0, 0);
  let up = Cartesian3.normalize(
    Cartesian3.cross(right, direction, new Cartesian3()),
    new Cartesian3()
  );
  if (options.bank) {
    const bank = (options.bank * Math.PI) / 180;
    const bankedRight = Cartesian3.add(
      Cartesian3.multiplyByScalar(right, Math.cos(bank), new Cartesian3()),
      Cartesian3.multiplyByScalar(up, Math.sin(bank), new Cartesian3()),
      new Cartesian3()
    );
    up = Cartesian3.normalize(
      Cartesian3.cross(bankedRight, direction, new Cartesian3()),
      new Cartesian3()
    );
    Cartesian3.clone(bankedRight, right);
  }
  return {
    positionWC: position,
    directionWC: direction,
    rightWC: right,
    upWC: up,
    verticalFovRadians: Math.PI / 3,
    aspectRatio: 16 / 9,
    altitudeMeters,
    velocityEastMetersPerSecond: 0,
    velocityNorthMetersPerSecond: options.speed ?? 0
  };
}

function bounds(latitude: number, longitude = LONGITUDE, radiusMeters = 100): WorldRelevanceBounds {
  return {
    center: Cartesian3.fromDegrees(longitude, latitude),
    radiusMeters
  };
}

describe("WorldRelevanceField", () => {
  it("expands the actual camera footprint with altitude", () => {
    const low = new WorldRelevanceField();
    const high = new WorldRelevanceField();
    low.update(view(152), 0);
    high.update(view(9_144), 0);

    expect(low.telemetry.coreAreaSquareMeters).toBeGreaterThan(0);
    expect(high.telemetry.coreAreaSquareMeters).toBeGreaterThan(low.telemetry.coreAreaSquareMeters);
    expect(high.telemetry.coreExtentMeters).toBeGreaterThan(low.telemetry.coreExtentMeters);
  });

  it("uses forward and pitched camera orientation rather than a radial annulus", () => {
    const field = new WorldRelevanceField();
    field.update(view(914), 0);

    const forward = field.scoreFor(bounds(LATITUDE + 0.02));
    const behind = field.scoreFor(bounds(LATITUDE - 0.02));
    expect(forward).toBeLessThan(behind);
  });

  it("clamps horizon-ray misses to a finite conservative footprint", () => {
    const field = new WorldRelevanceField();
    field.update(view(914, { pitch: 8 }), 0);

    expect(field.telemetry.fallbackGroundRays).toBeGreaterThan(0);
    expect(field.telemetry.coreAreaSquareMeters).toBeGreaterThan(0);
    expect(field.telemetry.coreExtentMeters).toBeGreaterThan(0);
    expect(field.telemetry.coreExtentMeters).toBeLessThanOrEqual(120_000);
  });

  it("remains finite with a steeply banked camera", () => {
    const field = new WorldRelevanceField();
    field.update(view(914, { pitch: -10, bank: 75 }), 0);

    expect(Number.isFinite(field.telemetry.coreAreaSquareMeters)).toBe(true);
    expect(Number.isFinite(field.telemetry.coreExtentMeters)).toBe(true);
  });

  it("has no predictive sweep at zero speed", () => {
    const field = new WorldRelevanceField();
    field.update(view(914, { speed: 0 }), 0);

    expect(field.telemetry.predictiveLengthMeters).toBe(0);
    expect(field.secondsUntilVisible(bounds(LATITUDE + 0.1))).toBe(Number.POSITIVE_INFINITY);
  });

  it("sweeps the footprint 20 seconds ahead at 750 kt", () => {
    const field = new WorldRelevanceField();
    const speed = 750 * 0.514444;
    field.update(view(914, { speed }), 0);

    expect(field.telemetry.predictiveLengthMeters).toBeCloseTo(7_716.66, 1);
    expect(field.secondsUntilVisible(bounds(LATITUDE + 0.02))).toBeGreaterThanOrEqual(0);
  });

  it("orders bands from current view to outside", () => {
    expect(WORLD_RELEVANCE_BANDS).toEqual([
      "CORE",
      "NEAR_GUARD",
      "MID_GUARD",
      "PREDICTIVE",
      "BACKGROUND",
      "OUTSIDE"
    ]);
  });

  it("promotes immediately but retains a demoted band through guard and dwell", () => {
    const field = new WorldRelevanceField();
    field.update(view(914), 0);
    const current = bounds(LATITUDE, LONGITUDE, 500);
    const far = bounds(LATITUDE - 2, LONGITUDE, 10);

    expect(field.stableBandFor("batch", current, 0)).toBe("CORE");
    expect(field.stableBandFor("batch", far, 100)).toBe("CORE");
    expect(field.stableBandFor("batch", far, 1_500)).toBe("OUTSIDE");
    expect(field.stableBandFor("batch", current, 1_501)).toBe("CORE");
  });

  it("returns deterministic output and skips identical high-frequency state", () => {
    const field = new WorldRelevanceField();
    const state = view(914, { speed: 386 });
    expect(field.update(state, 0)).toBe(true);
    const first = field.bandFor(bounds(LATITUDE + 0.03));
    expect(field.update(state, 10)).toBe(false);
    expect(field.bandFor(bounds(LATITUDE + 0.03))).toBe(first);
    expect(field.telemetry.fieldUpdates).toBe(1);
  });
});
