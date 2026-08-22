import { describe, expect, it } from "vitest";

import {
  neutralProfileAtLatitude,
  RegionalCharacterField
} from "../../src/world/character/RegionalCharacterField";

/**
 * With no resident samples every building's regional profile came from the
 * generic nearest-sample path, costing 2,320 ms per capture - 35% of all
 * synchronous building activation - to build a profile whose inputs are almost
 * entirely constant. The fast path must be exact, not approximate: latitude is
 * still used at full precision and no constant is rounded.
 *
 * The oracle is the generic path itself, reached through a field with zero
 * samples, so the test cannot drift from production semantics.
 */
function oracle(latitude: number) {
  return new RegionalCharacterField().sampleAt(latitude, 0);
}

function expectIdentical(latitude: number): void {
  const expected = oracle(latitude);
  const actual = neutralProfileAtLatitude(latitude);
  expect(actual.id).toBe(expected.id);
  expect(actual.primaryDistrict).toBe(expected.primaryDistrict);
  expect(actual.districtScores).toEqual(expected.districtScores);
  expect(actual.materialWeights).toEqual(expected.materialWeights);
  expect(actual.roofWeights).toEqual(expected.roofWeights);
  expect(actual.typicalFloorRange).toEqual(expected.typicalFloorRange);
  expect(actual.sources).toEqual(expected.sources);
  for (const key of [
    "towerProbability",
    "facadeSaturation",
    "glazingFraction",
    "setbackMeters",
    "greeneryFraction",
    "signageIntensity",
    "floodAdaptation",
    "density",
    "confidence"
  ] as const) {
    expect(actual[key]).toBe(expected[key]);
  }
}

describe("neutral regional profile fast path is exact", () => {
  it("matches the generic path at boundary and representative latitudes", () => {
    for (const latitude of [
      -89.999, -75, -70.0001, -70, -69.9999, -60, -45, -30, -10, -0.0001, 0, 0.0001, 10, 30, 45,
      60, 69.9999, 70, 70.0001, 75, 89.999
    ]) {
      expectIdentical(latitude);
    }
  });

  it("matches across 10,000 randomized latitudes", () => {
    let state = 987654321 >>> 0;
    const random = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    for (let i = 0; i < 10_000; i += 1) {
      expectIdentical(-90 + random() * 180);
    }
  });

  it("varies with latitude rather than collapsing to one profile", () => {
    const equator = neutralProfileAtLatitude(0);
    const polar = neutralProfileAtLatitude(80);
    expect(equator.facadeSaturation).not.toBe(polar.facadeSaturation);
    expect(equator.materialWeights).not.toEqual(polar.materialWeights);
  });

  it("saturates identically beyond the 70-degree cold clamp", () => {
    expect(neutralProfileAtLatitude(70)).toEqual(neutralProfileAtLatitude(85));
    expect(neutralProfileAtLatitude(-70)).toEqual(neutralProfileAtLatitude(-85));
  });

  it("returns independent objects so a caller cannot corrupt later profiles", () => {
    const first = neutralProfileAtLatitude(51.5);
    const second = neutralProfileAtLatitude(51.5);
    expect(first).not.toBe(second);
    expect(first.districtScores).not.toBe(second.districtScores);
    (first.districtScores as Record<string, number>).mixed = 999;
    expect(second.districtScores.mixed).toBe(0.12);
  });

  // §7: adding a sample must still take the generic nearest-sample path.
  it("leaves sample-present behaviour untouched", () => {
    const field = new RegionalCharacterField();
    const withoutSample = field.sampleAt(51.5, -0.45);
    field.install("s1", {
      latitude: 51.5,
      longitude: -0.45,
      radiusMeters: 50_000,
      signals: {
        meanAnnualTemperatureCelsius: 11,
        annualPrecipitationMillimeters: 600,
        elevationMeters: 20,
        terrainRuggedness: 0.05,
        populationDensityPerSquareKilometer: 5_600,
        builtAreaFraction: 0.72,
        nightLightIntensity: 0.8,
        treeCoverFraction: 0.12,
        aridLandFraction: 0.05,
        industrialLandFraction: 0.2,
        roadIntersectionDensity: 0.6,
        distanceToCoastMeters: 60_000,
        distanceToRiverMeters: 1_200,
        sourceConfidence: 0.8
      },
      sources: ["test"]
    } as never);
    const withSample = field.sampleAt(51.5, -0.45);
    expect(field.residentSampleCount).toBe(1);
    expect(withSample.id).not.toBe(withoutSample.id);
    expect(withSample.sources).toEqual(["test"]);
  });
});
