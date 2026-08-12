import { describe, expect, it } from "vitest";
import {
  nightCivilizationLod,
  perceivedCivilizationEnergy,
  deriveNightLightingState,
  type NightCivilizationWeights
} from "../../src/world/night";
import {
  detailBlendFor,
  earthAtNightAlphaFor,
  groundMetresPerPixel,
  imageryDebugTargets
} from "../../src/cesium/PlanetImagery";
import {
  headlightAlpha,
  taillightAlpha
} from "../../src/world/roads/ProceduralRoadRenderer";

/**
 * The required descent test.
 *
 * One place — Manhattan at 22:00 local — descended continuously from world
 * scale to short final, with every representation's weight recorded at each
 * stage. The assertions are the visual acceptance criteria stated as arithmetic:
 * the city may become richer on the way down, and it may become brighter, but
 * there must be no altitude at which it becomes *darker* because a
 * representation left before its successor arrived.
 */

const VERTICAL_FOV_RAD = Math.PI / 3;
const VIEWPORT_HEIGHT_PX = 1_080;
const FEET = 0.3048;

/** Ground resolution the player actually has at an altitude, on this display. */
function mppAt(altitudeMeters: number): number {
  return groundMetresPerPixel(altitudeMeters, VERTICAL_FOV_RAD, VIEWPORT_HEIGHT_PX);
}

/**
 * The profile includes the three upper handoff anchors plus every requested
 * normal-flight descent checkpoint.
 *
 * At a 60° vertical FOV on a 1080p display, 38,000 ft is already ~12 m/px.
 * The 250, 120 and 50 m/px samples make the global handoff observable; the
 * flight-altitude samples prove the hierarchy continues below it.
 */
const STAGES = [
  { name: "orbital / world scale", altitudeMeters: 9_000_000 },
  { name: "very high (~250 m/px)", altitudeMeters: 234_000 },
  { name: "high (~120 m/px)", altitudeMeters: 112_200 },
  { name: "upper transition (~50 m/px)", altitudeMeters: 46_750 },
  { name: "38,000 ft", altitudeMeters: 38_000 * FEET },
  { name: "25,000 ft", altitudeMeters: 25_000 * FEET },
  { name: "15,000 ft", altitudeMeters: 15_000 * FEET },
  { name: "10,000 ft", altitudeMeters: 10_000 * FEET },
  { name: "5,000 ft", altitudeMeters: 5_000 * FEET },
  { name: "2,000 ft", altitudeMeters: 2_000 * FEET },
  { name: "500 ft", altitudeMeters: 500 * FEET }
] as const;

interface DescentSample {
  name: string;
  altitudeMeters: number;
  metresPerPixel: number;
  detailBlend: number;
  earthAtNightImageryAlpha: number;
  imageryBasemapAlpha: number;
  weights: NightCivilizationWeights;
  energy: number;
}

/** Fly the profile once, carrying the detail-blend hysteresis between stages. */
function flyDescent(): DescentSample[] {
  let detailBlend = 0;
  return STAGES.map((stage) => {
    const metresPerPixel = mppAt(stage.altitudeMeters);
    detailBlend = detailBlendFor(metresPerPixel, detailBlend);
    const weights = nightCivilizationLod(metresPerPixel, {
      altitudeMeters: stage.altitudeMeters
    });
    return {
      name: stage.name,
      altitudeMeters: stage.altitudeMeters,
      metresPerPixel,
      detailBlend,
      earthAtNightImageryAlpha: earthAtNightAlphaFor(weights.earthNightWeight),
      imageryBasemapAlpha: imageryDebugTargets("composite", detailBlend).sentinelAlpha,
      weights,
      energy: perceivedCivilizationEnergy(weights)
    };
  });
}

describe("descending into NYC at night", () => {
  const descent = flyDescent();

  it("records the full ladder at every stage of the profile", () => {
    // Not an assertion so much as the artefact the requirement asks for: the
    // whole ladder, stage by stage, in the failure output of any test below.
    const table = descent.map((sample) => ({
      stage: sample.name,
      mpp: Number(sample.metresPerPixel.toFixed(3)),
      earthNightAlpha: Number(sample.earthAtNightImageryAlpha.toFixed(3)),
      earthNight: Number(sample.weights.earthNightWeight.toFixed(3)),
      cluster: Number(sample.weights.cityClusterWeight.toFixed(3)),
      majorRoad: Number(sample.weights.majorRoadGlowWeight.toFixed(3)),
      localRoad: Number(sample.weights.localRoadGlowWeight.toFixed(3)),
      proxy: Number(sample.weights.buildingProxyWeight.toFixed(3)),
      aggregate: Number(sample.weights.buildingAggregateWeight.toFixed(3)),
      floor: Number(sample.weights.floorWeight.toFixed(3)),
      window: Number(sample.weights.windowWeight.toFixed(3)),
      lamp: Number(sample.weights.streetLampWeight.toFixed(3)),
      traffic: Number(sample.weights.trafficWeight.toFixed(3)),
      spill: Number(sample.weights.localLightInteractionWeight.toFixed(3)),
      energy: Number(sample.energy.toFixed(3))
    }));
    expect(table).toHaveLength(STAGES.length);
    expect(table.every((row) => Number.isFinite(row.energy) && row.energy > 0)).toBe(true);
    expect(table).toMatchSnapshot();
  });

  it("never lets perceived civilization illumination fall on the way down", () => {
    for (let index = 1; index < descent.length; index += 1) {
      const higher = descent[index - 1];
      const lower = descent[index];
      expect(lower.metresPerPixel).toBeLessThan(higher.metresPerPixel);
      expect(
        lower.energy,
        `${higher.name} → ${lower.name} lost light: ${higher.energy} → ${lower.energy}`
      ).toBeGreaterThanOrEqual(higher.energy);
    }
    // And the point of the whole exercise: arriving is dramatically brighter
    // than departing, not merely equal to it.
    expect(descent.at(-1)!.energy).toBeGreaterThan(descent[0].energy * 3);
  });

  it("has no altitude between the stages where the city goes dark", () => {
    // The stages are checkpoints; the defect this exists to catch lives
    // *between* them, where one representation's fade and its successor's rise
    // may not overlap. Sweep the whole continuum densely instead of trusting
    // seven samples.
    let previous = Number.NEGATIVE_INFINITY;
    let worst = { drop: 0, mpp: 0 };
    for (let logMpp = Math.log10(50_000); logMpp >= Math.log10(0.05); logMpp -= 0.001) {
      const mpp = 10 ** logMpp;
      const energy = perceivedCivilizationEnergy(nightCivilizationLod(mpp));
      if (energy < previous - 1e-9 && previous - energy > worst.drop) {
        worst = { drop: previous - energy, mpp };
      }
      previous = energy;
    }
    expect(worst, `civilization illumination dipped at ${worst.mpp} m/px`).toEqual({
      drop: 0,
      mpp: 0
    });
  });

  it("keeps every representation continuous and free of dead bands", () => {
    const KEYS = Object.keys(nightCivilizationLod(1)) as (keyof NightCivilizationWeights)[];
    let previous = nightCivilizationLod(50_000);
    for (let logMpp = Math.log10(50_000); logMpp >= Math.log10(0.05); logMpp -= 0.002) {
      const mpp = 10 ** logMpp;
      const weights = nightCivilizationLod(mpp);
      for (const key of KEYS) {
        expect(Number.isFinite(weights[key])).toBe(true);
        expect(weights[key]).toBeGreaterThanOrEqual(0);
        expect(weights[key]).toBeLessThanOrEqual(1);
        // Continuity: no step between adjacent samples of a curve that is
        // supposed to be smooth. A pop is a discontinuity the player sees.
        expect(
          Math.abs(weights[key] - previous[key]),
          `${key} stepped at ${mpp} m/px`
        ).toBeLessThan(0.02);
      }
      // No dead band: somewhere below world scale there is always a
      // representation carrying the city, and by the time detail matters the
      // ladder is well clear of nothing-at-all.
      if (mpp <= 1_400) {
        const total = KEYS.reduce((sum, key) => sum + weights[key], 0);
        expect(total, `nothing represents the city at ${mpp} m/px`).toBeGreaterThan(0.5);
      }
      previous = weights;
    }
  });

  it("crossfades each representation into its successor rather than switching", () => {
    // For every pair of adjacent rungs, wherever the coarser one is materially
    // fading the finer one must already be present. This is §9's "when one
    // representation fades, its successor must already be rising".
    const LADDER: (keyof NightCivilizationWeights)[] = [
      "earthNightWeight",
      "cityClusterWeight",
      "buildingProxyWeight",
      "buildingAggregateWeight"
    ];
    for (let rung = 0; rung < LADDER.length - 1; rung += 1) {
      const coarse = LADDER[rung];
      let handoffs = 0;
      for (let logMpp = Math.log10(5_000); logMpp >= Math.log10(0.05); logMpp -= 0.002) {
        const mpp = 10 ** logMpp;
        const here = nightCivilizationLod(mpp);
        const finer = nightCivilizationLod(mpp / 1.002);
        const fading = finer[coarse] < here[coarse] - 1e-6;
        if (!fading || here[coarse] < 0.02) continue;
        handoffs += 1;
        const successors = LADDER.slice(rung + 1).reduce((sum, key) => sum + here[key], 0);
        expect(
          successors,
          `${coarse} was fading at ${mpp} m/px with nothing behind it`
        ).toBeGreaterThan(0);
      }
      expect(handoffs, `${coarse} never hands over`).toBeGreaterThan(0);
    }
  });

  it("keeps the basemap dark while civilization resolves", () => {
    for (const sample of descent) {
      // Nothing in the descent brightens the satellite imagery. Night darkness
      // is globe lighting's job; this layer is held at a constant 1.0 and only
      // the *civilization* terms climb.
      expect(sample.imageryBasemapAlpha).toBe(1);
    }
    // Earth at Night is a global-tier layer and must retreat as local detail
    // takes over, never grow into a magnified beige wash on the runway.
    for (let index = 1; index < descent.length; index += 1) {
      expect(descent[index].earthAtNightImageryAlpha).toBeLessThanOrEqual(
        descent[index - 1].earthAtNightImageryAlpha + 1e-9
      );
    }
    expect(descent.at(-1)!.earthAtNightImageryAlpha).toBe(0);
    // …and while it retreats, the illumination the player perceives grows.
    const first = descent.findIndex(
      (sample) => sample.earthAtNightImageryAlpha < descent[0].earthAtNightImageryAlpha
    );
    expect(first).toBeGreaterThan(0);
    expect(descent.at(-1)!.energy).toBeGreaterThan(descent[first].energy);
  });

  it("resolves the ladder in order: clusters, roads, mass, floors, windows, streets", () => {
    const at = (altitudeFeet: number) =>
      nightCivilizationLod(mppAt(altitudeFeet * FEET), { altitudeMeters: altitudeFeet * FEET });

    const orbital = nightCivilizationLod(mppAt(9_000_000), { altitudeMeters: 9_000_000 });
    expect(orbital.earthNightWeight).toBeGreaterThan(0.9);
    expect(orbital.windowWeight).toBe(0);
    expect(orbital.streetLampWeight).toBe(0);

    const high = at(38_000);
    const medium = at(10_000);
    const low = at(5_000);
    const veryLow = at(500);

    // FL380 / ~12 m/px is already a living city, not the endpoint after the
    // interesting handoffs have already happened.
    expect(high.earthNightWeight).toBe(0);
    expect(high.cityClusterWeight).toBeGreaterThan(0.15);
    expect(high.majorRoadGlowWeight).toBeGreaterThan(0.6);
    expect(high.localRoadGlowWeight).toBeGreaterThan(0.25);
    expect(high.buildingProxyWeight).toBeGreaterThan(0.1);
    expect(high.buildingAggregateWeight).toBeGreaterThan(0.6);
    expect(high.floorWeight).toBeGreaterThan(0.1);
    expect(high.windowWeight).toBeGreaterThan(0.03);
    expect(high.windowWeight).toBeLessThan(0.25);
    expect(high.streetLampWeight).toBeGreaterThan(0.05);
    expect(high.trafficWeight).toBeGreaterThan(0.6);

    // Medium: the local grid dominates the corridors, panes are resolving.
    expect(medium.localRoadGlowWeight).toBeGreaterThan(medium.majorRoadGlowWeight);
    expect(medium.windowWeight).toBeGreaterThan(high.windowWeight);
    expect(medium.trafficWeight).toBeGreaterThan(high.trafficWeight);

    // Low: individual fixtures and vehicles.
    expect(low.streetLampWeight).toBeGreaterThan(medium.streetLampWeight);
    expect(low.trafficWeight).toBeGreaterThan(0.5);

    // Very low: everything local, including light landing on surfaces.
    expect(veryLow.windowWeight).toBeGreaterThan(0.99);
    expect(veryLow.streetLampWeight).toBeGreaterThan(0.9);
    expect(veryLow.localLightInteractionWeight).toBeGreaterThan(0.9);
    expect(veryLow.earthNightWeight).toBe(0);
  });

  it("refuses to resolve streetlamps for a camera zoomed in from cruise", () => {
    // Ground resolution is the primary signal, but it cannot tell a low pass
    // from a telephoto shot at FL380. Altitude is the supporting context that
    // separates them, and it may only ever subtract.
    const lowPass = nightCivilizationLod(0.2, { altitudeMeters: 300 });
    const zoomed = nightCivilizationLod(0.2, { altitudeMeters: 11_600 });
    expect(lowPass.streetLampWeight).toBeGreaterThan(0.9);
    expect(zoomed.streetLampWeight).toBeLessThan(0.3);
    expect(zoomed.localLightInteractionWeight).toBeLessThan(
      lowPass.localLightInteractionWeight
    );
    // Never additive: no altitude makes any weight exceed the m/px ladder.
    const ungated = nightCivilizationLod(0.2);
    for (const key of Object.keys(ungated) as (keyof NightCivilizationWeights)[]) {
      expect(zoomed[key]).toBeLessThanOrEqual(ungated[key] + 1e-9);
      expect(lowPass[key]).toBeLessThanOrEqual(ungated[key] + 1e-9);
    }
  });

  it("drives traffic and lamp emission from the ladder, not from a night boolean", () => {
    const cruise = nightCivilizationLod(mppAt(20_000 * FEET), {
      altitudeMeters: 20_000 * FEET
    });
    const local = nightCivilizationLod(mppAt(500 * FEET), { altitudeMeters: 500 * FEET });
    // Vehicles get brighter as they resolve, and they never disappear on the
    // way: the mid-altitude corridor still carries moving light.
    expect(headlightAlpha(1, cruise.trafficWeight)).toBeGreaterThan(0);
    expect(headlightAlpha(1, local.trafficWeight)).toBeGreaterThan(
      headlightAlpha(1, cruise.trafficWeight)
    );
    expect(taillightAlpha(1, local.trafficWeight)).toBeGreaterThan(
      taillightAlpha(1, cruise.trafficWeight)
    );
    expect(headlightAlpha(1, local.trafficWeight)).toBeLessThanOrEqual(1);
  });

  it("publishes the envelope on the lighting state the renderers consume", () => {
    const state = deriveNightLightingState({
      dayFraction: 22 / 24,
      nightFactor: 1,
      groundMetresPerPixel: mppAt(2_000 * FEET),
      altitudeMeters: 2_000 * FEET
    });
    expect(state.perceivedCivilizationEnergy).toBeCloseTo(
      perceivedCivilizationEnergy(state),
      12
    );
    expect(state.localTimeHours).toBeCloseTo(22, 6);
    expect(state.windowWeight).toBeGreaterThan(0.95);
  });
});
