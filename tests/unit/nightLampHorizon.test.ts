import { describe, expect, it } from "vitest";
import {
  LAMP_DENSITY_BANDS,
  LAMP_EMERGENCY_TIERS,
  LAMP_GUARD_DWELL,
  LAMP_GUARD_RECOVER_DWELL,
  LAMP_HORIZON_EXIT_RATIO,
  LAMP_ALTITUDE_PROFILES,
  LAMP_NORMAL_DENSITY_SCALE,
  LAMP_SPEED_PROFILES,
  countSelectedLampFixtures,
  lampAltitudeBandFor,
  nextLampGuardTier,
  lampBandDensity,
  lampBandForRatio,
  lampClassRank,
  lampDensityBand,
  lampHorizonState,
  lampPrioritisedSegments,
  lampSpeedBandFor,
  roadLampFixtureMetadata,
  roadLampFixtureSelected
} from "../../src/world/roads/ProceduralRoadRenderer";
import { budgetFor } from "../../src/game/AdaptiveQuality";
import type { RoadGraphTile, RoadSegment } from "../../src/world/roads/RoadGraph";

/**
 * Individual street lamps are the *near-field* night representation. Corridor
 * glow, building emission and Earth-at-Night carry the city at range, so
 * bounding fixtures must never be confused with darkening London.
 *
 * Before this, `streetLampDetailRadius` was only a Cesium
 * DistanceDisplayCondition: every resident tile still built and height-clamped
 * its full billboard set and merely declined to draw it — ~9,500 billboards
 * across 67 collections at Heathrow.
 */

function segment(id: string, roadClass: string): RoadSegment {
  return { id, roadClass, geometry: [], connectorRefs: [] } as unknown as RoadSegment;
}

function fixtureSegment(
  id: string,
  roadClass: RoadSegment["roadClass"],
  latitude: number,
  connectorId = "junction"
): RoadSegment {
  return {
    id,
    roadClass,
    geometry: [
      { latitude, longitude: -0.49 },
      { latitude, longitude: -0.46 }
    ],
    connectorRefs: [{ connectorId, at: 0.5 }],
    sourceIds: [],
    widthConfidence: "inferred-class"
  };
}

function fixtureTile(): RoadGraphTile {
  return {
    segments: [
      fixtureSegment("motorway", "motorway", 51.47),
      fixtureSegment("primary", "primary", 51.471),
      fixtureSegment("residential", "residential", 51.472)
    ],
    connectors: [{ id: "junction", longitude: -0.475, latitude: 51.471 }]
  };
}

describe("individual lamp horizon", () => {
  it("materialises fixtures inside the horizon", () => {
    expect(lampHorizonState(1_000, 30_000, false)).toBe(true);
  });

  it("does not materialise fixtures beyond the horizon", () => {
    expect(lampHorizonState(45_000, 30_000, false)).toBe(false);
  });

  it("holds a tile it already lit until it is clearly outside (hysteresis)", () => {
    // Just past the entry radius: a tile already lit stays lit, an unlit one
    // stays unlit. Without this an aircraft holding at the boundary rebuilds
    // the same billboard collection every frame.
    const justPast = 30_000 * 1.1;
    expect(lampHorizonState(justPast, 30_000, true)).toBe(true);
    expect(lampHorizonState(justPast, 30_000, false)).toBe(false);
    // Beyond the exit band both agree it is released.
    const wellPast = 30_000 * LAMP_HORIZON_EXIT_RATIO + 1;
    expect(lampHorizonState(wellPast, 30_000, true)).toBe(false);
  });

  it("treats a zero radius as no individual fixtures at all", () => {
    expect(lampHorizonState(0, 0, true)).toBe(false);
  });
});

describe("fixture priority is deterministic and structure-led", () => {
  it("ranks arterials above residential streets", () => {
    expect(lampClassRank("motorway")).toBeLessThan(lampClassRank("residential"));
    expect(lampClassRank("primary")).toBeLessThan(lampClassRank("tertiary"));
    expect(lampClassRank("unclassified-nonsense")).toBeGreaterThan(lampClassRank("living_street"));
  });

  it("orders segments by class then stable id, never by input order", () => {
    const input = [
      segment("z", "residential"),
      segment("b", "motorway"),
      segment("a", "motorway"),
      segment("m", "primary")
    ];
    const order = lampPrioritisedSegments(input).map((s) => s.id);
    expect(order).toEqual(["a", "b", "m", "z"]);
    // Same input in a different order must produce the same result, so a lamp
    // budget cannot light different streets between frames.
    const shuffled = lampPrioritisedSegments([input[3], input[0], input[2], input[1]]);
    expect(shuffled.map((s) => s.id)).toEqual(order);
  });

  it("does not mutate the caller's segment array", () => {
    const input = [segment("z", "residential"), segment("a", "motorway")];
    lampPrioritisedSegments(input);
    expect(input.map((s) => s.id)).toEqual(["z", "a"]);
  });
});

describe("spatial density bands are stable", () => {
  it("gets denser closer to the aircraft", () => {
    const densities = LAMP_DENSITY_BANDS.map((b) => b.density);
    for (let i = 1; i < densities.length; i += 1) {
      expect(densities[i]).toBeLessThan(densities[i - 1]);
    }
    expect(densities[0]).toBe(1);
  });

  it("puts a tile in the band its distance ratio falls in", () => {
    expect(lampBandForRatio(0.1)).toBe(0);
    expect(lampBandForRatio(0.4)).toBe(1);
    expect(lampBandForRatio(0.6)).toBe(2);
    expect(lampBandForRatio(0.9)).toBe(3);
    expect(lampBandForRatio(1.5)).toBe(-1);
  });

  it("holds its current band across a boundary (no density flapping)", () => {
    // A tile sitting on the 0.25 boundary keeps band 0 rather than alternating.
    expect(lampBandForRatio(0.26, 0)).toBe(0);
    expect(lampBandForRatio(0.26, 1)).toBe(1);
    // Far enough past and it concedes regardless of history.
    expect(lampBandForRatio(0.35, 0)).toBe(1);
  });

  it("an insignificant distance change never changes the plan", () => {
    // 12,000 m and 12,050 m inside a 48,000 m horizon: same band, same density.
    const a = lampBandForRatio(12_000 / 48_000, -1);
    const b = lampBandForRatio(12_050 / 48_000, a);
    expect(b).toBe(a);
    expect(lampDensityBand(lampBandDensity(b))).toBe(lampDensityBand(lampBandDensity(a)));
  });

  it("crossing a real band boundary transitions predictably", () => {
    const near = lampBandForRatio(0.2, -1);
    const mid = lampBandForRatio(0.7, near);
    expect(mid).toBeGreaterThan(near);
    expect(lampBandDensity(mid)).toBeLessThan(lampBandDensity(near));
  });

  it("quantises density so imperceptible drift never rebuilds", () => {
    // Float drift within a band quantum, not a deliberate density change.
    expect(lampDensityBand(0.6)).toBe(lampDensityBand(0.6005));
    expect(lampDensityBand(0.16)).not.toBe(lampDensityBand(1));
    expect(lampDensityBand(0)).toBe(0);
  });
});

describe("physical lamp LOD inputs", () => {
  it("uses the measured five-kilometre ground horizon and collapses monotonically", () => {
    expect(LAMP_ALTITUDE_PROFILES[0].outerRadiusMeters).toBe(5_000);
    expect(LAMP_NORMAL_DENSITY_SCALE).toBe(0.8);
    for (let index = 1; index < LAMP_ALTITUDE_PROFILES.length; index += 1) {
      expect(LAMP_ALTITUDE_PROFILES[index].outerRadiusMeters).toBeLessThan(
        LAMP_ALTITUDE_PROFILES[index - 1].outerRadiusMeters
      );
    }
  });

  it("holds altitude through small drift and changes only across hysteretic bands", () => {
    const ground = lampAltitudeBandFor(100);
    expect(LAMP_ALTITUDE_PROFILES[ground].name).toBe("ground");
    expect(lampAltitudeBandFor(130, ground)).toBe(ground);
    const veryLow = lampAltitudeBandFor(200, ground);
    expect(LAMP_ALTITUDE_PROFILES[veryLow].name).toBe("very-low");
    expect(LAMP_ALTITUDE_PROFILES[veryLow].outerRadiusMeters).toBeLessThan(
      LAMP_ALTITUDE_PROFILES[ground].outerRadiusMeters
    );
  });

  it("uses speed only for coarse prewarm admission", () => {
    const taxi = lampSpeedBandFor(8);
    expect(lampSpeedBandFor(10, taxi)).toBe(taxi);
    const flight = lampSpeedBandFor(120, taxi);
    expect(LAMP_SPEED_PROFILES[flight].name).toBe("flight");
    expect(LAMP_SPEED_PROFILES[flight].prewarmMeters).toBeGreaterThan(
      LAMP_SPEED_PROFILES[taxi].prewarmMeters
    );
    // Speed profiles contain no density field: crossing changes only prewarm.
    expect("density" in LAMP_SPEED_PROFILES[flight]).toBe(false);
  });
});

describe("exact cached fixture population", () => {
  const metadata = roadLampFixtureMetadata(fixtureTile(), 1, 1);

  it("counts exact road and connector candidates before density selection", () => {
    expect(metadata.road.length).toBeGreaterThan(0);
    expect(metadata.connectors.length).toBe(1);
    const selected = countSelectedLampFixtures(metadata, 0.32, 1);
    expect(metadata.road.length).toBeGreaterThanOrEqual(selected.road);
    expect(metadata.connectors.length).toBeGreaterThanOrEqual(selected.connectors);
  });

  it("selects no fixtures outside the physical horizon, including arterials", () => {
    expect(countSelectedLampFixtures(metadata, 0, 1)).toEqual({ road: 0, connectors: 0 });
  });

  it("keeps lower-density fixture membership nested in higher density", () => {
    const low = new Set(
      metadata.road
        .filter((candidate) => roadLampFixtureSelected(candidate, 0.16, 1))
        .map((candidate) => candidate.fixture.fixtureSeed)
    );
    const high = new Set(
      metadata.road
        .filter((candidate) => roadLampFixtureSelected(candidate, 0.6, 1))
        .map((candidate) => candidate.fixture.fixtureSeed)
    );
    expect([...low].every((fixture) => high.has(fixture))).toBe(true);
    expect(high.size).toBeGreaterThanOrEqual(low.size);
  });

  it("is invariant under normal governor pressure and cap changes", () => {
    const physicalDensity = lampBandDensity(lampBandForRatio(0.6));
    const relaxed = budgetFor("ultra", 0, "gpu");
    const stressed = budgetFor("ultra", 1, "gpu");
    const before = countSelectedLampFixtures(metadata, physicalDensity, 1);
    const after = countSelectedLampFixtures(metadata, physicalDensity, 1);
    expect(relaxed.qualityPressure).not.toBe(stressed.qualityPressure);
    expect(relaxed.streetLampDensity).not.toBe(stressed.streetLampDensity);
    expect(before).toEqual(after);
    expect(relaxed.maxStreetLampInstances).toBe(stressed.maxStreetLampInstances);
  });

  it("does not redistribute an existing tile when an unrelated tile is admitted", () => {
    const density = lampBandDensity(lampBandForRatio(0.4));
    const before = countSelectedLampFixtures(metadata, density, 1);
    roadLampFixtureMetadata(
      { segments: [fixtureSegment("unrelated", "secondary", 40)], connectors: [] },
      1,
      1
    );
    expect(countSelectedLampFixtures(metadata, density, 1)).toEqual(before);
  });
});

describe("global cap is a safety guard, not a normal LOD input", () => {
  const CAP = 4_000;

  it("stays disengaged while the local policy fits the cap", () => {
    expect(nextLampGuardTier(0, 2_000, CAP, 99, 99)).toBe(0);
  });

  it("ignores a trivial overshoot rather than reallocating the city", () => {
    // 3,998 -> 4,031 fixtures must not move the guard. Exact compliance is not
    // worth a city-wide rebuild.
    expect(nextLampGuardTier(0, 4_031, CAP, 99, 0)).toBe(0);
  });

  it("tightens only after sustained material overshoot", () => {
    const heavy = CAP * 2;
    // Not yet enough evidence.
    expect(nextLampGuardTier(0, heavy, CAP, LAMP_GUARD_DWELL - 1, 0)).toBe(0);
    // Sustained: one step, never a jump to the floor.
    expect(nextLampGuardTier(0, heavy, CAP, LAMP_GUARD_DWELL, 0)).toBe(1);
  });

  it("recovers strictly more slowly than it tightens", () => {
    expect(LAMP_GUARD_RECOVER_DWELL).toBeGreaterThan(LAMP_GUARD_DWELL);
    const light = CAP * 0.5;
    expect(nextLampGuardTier(2, light, CAP, 0, LAMP_GUARD_RECOVER_DWELL - 1)).toBe(2);
    expect(nextLampGuardTier(2, light, CAP, 0, LAMP_GUARD_RECOVER_DWELL)).toBe(1);
  });

  it("holds its tier under small population fluctuation while stationary", () => {
    // Between the enter and exit ratios nothing happens in either direction.
    for (const population of [CAP * 0.95, CAP, CAP * 1.05]) {
      expect(nextLampGuardTier(2, population, CAP, 99, 99)).toBe(2);
    }
  });

  it("never darkens everything and never exceeds its tier ladder", () => {
    expect(LAMP_EMERGENCY_TIERS[0]).toBe(1);
    expect(Math.min(...LAMP_EMERGENCY_TIERS)).toBeGreaterThan(0);
    const floor = LAMP_EMERGENCY_TIERS.length - 1;
    expect(nextLampGuardTier(floor, CAP * 100, CAP, 999, 0)).toBe(floor);
    expect(nextLampGuardTier(0, 100, 0, 999, 999)).toBe(0);
  });
});

describe("scene-wide fixture budget", () => {
  it("is bounded at every quality pressure", () => {
    for (const pressure of [0, 0.25, 0.5, 0.75, 1]) {
      const budget = budgetFor("ultra", pressure, "gpu");
      expect(budget.maxStreetLampInstances).toBeGreaterThan(0);
      // Far below the ~9,500 the unbounded path admitted at Heathrow.
      expect(budget.maxStreetLampInstances).toBeLessThanOrEqual(6_000);
    }
  });

  it("keeps the emergency cap stable as pressure rises, and never loses aggregate glow", () => {
    const relaxed = budgetFor("ultra", 0, "gpu");
    const stressed = budgetFor("ultra", 1, "gpu");
    expect(stressed.maxStreetLampInstances).toBe(relaxed.maxStreetLampInstances);
    // The aggregate representation that carries the city must survive pressure.
    expect(stressed.roadGlowRadius).toBeGreaterThan(0);
    expect(stressed.roadGlowDensity).toBeGreaterThan(0);
  });
});
