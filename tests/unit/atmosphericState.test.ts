import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  deriveAtmosphericState,
  type AtmosphericInputs
} from "../../src/world/weather/AtmosphericState";
import type { WeatherSample } from "../../src/world/weather/WeatherTypes";

/**
 * One atmosphere, driving every effect.
 *
 * These are written as the spec's visual acceptance scenarios rather than as
 * field-by-field assertions, because the property that matters is not "humidity
 * is 0.6" — it is that a dry midday and a humid coastal morning produce
 * genuinely different atmospheres, and that the numbers the vapour, cloud and
 * god-ray systems read from them point the same way.
 */

function weather(overrides: Partial<WeatherSample> = {}): WeatherSample {
  return {
    cloudiness: 0.1,
    rainIntensity: 0,
    fogDensity: 0,
    turbidity: 2.6,
    windSpeed: 4,
    windDirection: 0,
    lightning: 0,
    turbulence: 0.05,
    ...overrides
  };
}

function state(overrides: Partial<AtmosphericInputs> = {}) {
  return deriveAtmosphericState({
    weather: weather(),
    sunDirection: new THREE.Vector3(0, 1, 0),
    sunColor: new THREE.Color(0xffffff),
    dayFactor: 1,
    altitudeAGL: 500,
    altitudeMSL: 500,
    terrainElevationMSL: 0,
    ...overrides
  });
}

describe("clear dry midday", () => {
  const clear = state({ weather: weather({ humidity: 0.2, cloudiness: 0.05 }) });

  it("has little moisture available to condense", () => {
    expect(clear.moistureAvailableForCondensation).toBeLessThan(0.35);
  });

  it("is bright, with almost no golden-hour warmth", () => {
    expect(clear.directSunlight).toBeGreaterThan(0.9);
    expect(clear.goldenHour).toBeLessThan(0.05);
  });

  it("sees a long way", () => {
    expect(clear.visibilityMeters).toBeGreaterThan(80_000);
  });
});

describe("humid coastal morning", () => {
  const humid = state({
    weather: weather({ humidity: 0.9, cloudiness: 0.55, turbidity: 6, cloudBaseAGL: 600 }),
    sunDirection: new THREE.Vector3(0, 0.03, 1).normalize(),
    dayFactor: 0.35
  });
  const dryNoon = state({ weather: weather({ humidity: 0.2 }) });

  it("holds far more moisture for condensation than a dry midday", () => {
    expect(humid.moistureAvailableForCondensation).toBeGreaterThan(
      dryNoon.moistureAvailableForCondensation * 2
    );
  });

  it("is in the golden-hour band with a low sun", () => {
    expect(humid.goldenHour).toBeGreaterThan(0.5);
  });

  it("holds more scattering medium than clear dry air, so shafts can form", () => {
    expect(humid.atmosphericDensity).toBeGreaterThan(dryNoon.atmosphericDensity);
  });
});

describe("high-altitude dry cruise", () => {
  const cruise = state({ altitudeAGL: 11_000, altitudeMSL: 11_000 });
  const low = state({ altitudeAGL: 300, altitudeMSL: 300 });

  it("thins the haze, which is why the horizon sharpens as you climb", () => {
    expect(cruise.atmosphericDensity).toBeLessThan(low.atmosphericDensity * 0.35);
  });

  it("supports contrails where the low-level air does not", () => {
    const moistCruise = state({
      weather: weather({ humidity: 0.8 }),
      altitudeAGL: 11_000,
      altitudeMSL: 11_000
    });
    expect(moistCruise.contrailProbability).toBeGreaterThan(0);
    expect(low.contrailProbability).toBe(0);
  });

  it("produces little low-level condensation despite the altitude", () => {
    expect(cruise.moistureAvailableForCondensation).toBeLessThan(0.3);
  });
});

describe("flying into cloud", () => {
  const inside = state({
    weather: weather({ cloudiness: 0.9, cloudBaseAGL: 800 }),
    altitudeAGL: 1_200,
    altitudeMSL: 1_200
  });

  it("knows it is inside the deck", () => {
    expect(inside.insideCloud).toBe(true);
    expect(inside.aboveCloudDeck).toBe(false);
  });

  it("collapses visibility and direct sunlight together", () => {
    // The same fact, reaching the fog system and the god-ray system as one
    // number rather than as two that can disagree.
    expect(inside.visibilityMeters).toBeLessThan(2_000);
    expect(inside.directSunlight).toBeLessThan(0.1);
  });

  it("uses the shared physical cloud bounds instead of a conflicting weather deck", () => {
    const physical = state({
      weather: weather({ cloudiness: 0.05, cloudBaseAGL: 5_000 }),
      altitudeAGL: 1_500,
      altitudeMSL: 1_500,
      cloudState: {
        lowCoverage: 0.9,
        midCoverage: 0,
        highCoverage: 0,
        cloudBaseAGL: 1_000,
        cloudTopAGL: 2_000,
        opticalThickness: 18,
        motionEastMetersPerSecond: 0,
        motionNorthMetersPerSecond: 0,
        assimilationWeight: 0.9,
        source: "noaa-goes19-abi-l2",
        phase: "supercooled-liquid",
        liquidWaterContent: 0.8,
        iceWaterContent: 0.1
      }
    });
    expect(physical.insideCloud).toBe(true);
    expect(physical.cloudCoverage).toBe(0.9);
    expect(physical.cloudBaseMSL).toBe(1_000);
    expect(physical.cloudTopMSL).toBe(2_000);
  });
});

describe("breaking above the cloud deck", () => {
  it("reports being above it, in full sun", () => {
    const above = state({
      weather: weather({ cloudiness: 0.9, cloudBaseAGL: 800 }),
      altitudeAGL: 9_000,
      altitudeMSL: 9_000
    });
    expect(above.aboveCloudDeck).toBe(true);
    expect(above.insideCloud).toBe(false);
    expect(above.directSunlight).toBeGreaterThan(above.dayFactor * 0.1);
  });

  it("puts a storm's cloud top far above a fair-weather one", () => {
    const fair = state({ weather: weather({ cloudiness: 0.2 }) });
    const storm = state({ weather: weather({ cloudiness: 1, rainIntensity: 0.9 }) });
    expect(storm.cloudTopMSL - storm.cloudBaseMSL).toBeGreaterThan(
      (fair.cloudTopMSL - fair.cloudBaseMSL) * 3
    );
  });
});

describe("the derivation is a pure function of its inputs", () => {
  it("gives the same atmosphere for the same conditions every time", () => {
    const inputs: Partial<AtmosphericInputs> = {
      weather: weather({ humidity: 0.7, cloudiness: 0.4 }),
      altitudeAGL: 2_400,
      altitudeMSL: 2_600
    };
    const a = state(inputs);
    const b = state(inputs);
    expect(a.moistureAvailableForCondensation).toBe(b.moistureAvailableForCondensation);
    expect(a.visibilityMeters).toBe(b.visibilityMeters);
    expect(a.cloudTopMSL).toBe(b.cloudTopMSL);
  });

  it("does not alias the caller's sun vector or colour", () => {
    // Consumers hold this struct for a frame; the atmosphere keeps mutating its
    // own vectors in place. Sharing them would let the sun move underneath a
    // consumer mid-frame.
    const sunDirection = new THREE.Vector3(0, 1, 0);
    const sunColor = new THREE.Color(0xffffff);
    const derived = state({ sunDirection, sunColor });
    sunDirection.set(1, 0, 0);
    sunColor.setHex(0x000000);
    expect(derived.sunDirection.y).toBe(1);
    expect(derived.sunColor.getHex()).toBe(0xffffff);
  });

  it("carries the raw observation through unmodified", () => {
    const observation = weather({ humidity: 0.42 });
    expect(state({ weather: observation }).weather).toBe(observation);
  });

  it("survives a weather sample with no optional fields at all", () => {
    // Hand-authored presets predate the live-observation fields.
    const derived = state({ weather: weather() });
    expect(Number.isFinite(derived.moistureAvailableForCondensation)).toBe(true);
    expect(Number.isFinite(derived.cloudBaseMSL)).toBe(true);
    expect(Number.isFinite(derived.visibilityMeters)).toBe(true);
  });
});

describe("wind becomes a world vector the effects can advect with", () => {
  it("points where the weather says, at the speed it says", () => {
    const derived = state({
      weather: weather({ windSpeed: 12, windDirection: Math.PI / 2 })
    });
    expect(derived.wind.length()).toBeCloseTo(12, 5);
    expect(derived.wind.x).toBeCloseTo(12, 5);
    expect(derived.wind.y).toBe(0);
  });
});
