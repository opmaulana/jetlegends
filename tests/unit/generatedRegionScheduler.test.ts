import { describe, expect, it } from "vitest";
import {
  GeneratedRegionScheduler,
  buildingCellKey,
  cellContainsPoint,
  cellEnvelopeForBounds,
  densityChangeIsInert,
  footprintExtent,
  populationDensityFor
} from "../../src/world/buildings/GeneratedRegionScheduler";
import { roadAwareFallbackBuildings } from "../../src/world/buildings";
import type { GeoPoint, RoadGraphTile, RoadSegment } from "../../src/world/roads";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingGraph";

/**
 * A faithful stand-in for the generated half of SemanticCivilizationSystem.
 *
 * Everything that feeds `roadAwareFallbackBuildings` is reproduced exactly:
 * the first-vertex building index, the one-cell guard ring, the density
 * formula and the maximumBuildings tiers. The only thing that varies between
 * the two drive modes is *when* a region is recomputed, which is precisely what
 * the golden comparison is meant to isolate.
 */
class GeneratedWorldHarness {
  readonly roadFeatures = new Map<string, RoadGraphTile>();
  readonly buildings = new Map<string, SemanticBuilding>();
  readonly generated = new Map<string, readonly SemanticBuilding[]>();
  readonly scheduler = new GeneratedRegionScheduler();
  private readonly roadRevisions = new Map<string, number>();
  private spatialIndex = new Map<string, SemanticBuilding[]>();
  private indexDirty = true;
  recomputes = 0;

  private rebuildIndex(): void {
    this.spatialIndex = new Map();
    for (const building of this.buildings.values()) {
      const point = building.footprint.polygons[0]?.outer[0];
      if (!point) continue;
      const cell = buildingCellKey(point.longitude, point.latitude);
      const bucket = this.spatialIndex.get(cell) ?? [];
      bucket.push(building);
      this.spatialIndex.set(cell, bucket);
    }
    this.indexDirty = false;
  }

  private bounds(tile: RoadGraphTile) {
    let minLongitude = Number.POSITIVE_INFINITY;
    let minLatitude = Number.POSITIVE_INFINITY;
    let maxLongitude = Number.NEGATIVE_INFINITY;
    let maxLatitude = Number.NEGATIVE_INFINITY;
    for (const segment of tile.segments) {
      for (const point of segment.geometry) {
        minLongitude = Math.min(minLongitude, point.longitude);
        minLatitude = Math.min(minLatitude, point.latitude);
        maxLongitude = Math.max(maxLongitude, point.longitude);
        maxLatitude = Math.max(maxLatitude, point.latitude);
      }
    }
    if (!Number.isFinite(minLongitude)) return undefined;
    return { minLongitude, minLatitude, maxLongitude, maxLatitude };
  }

  private localBuildings(bounds: NonNullable<ReturnType<GeneratedWorldHarness["bounds"]>>) {
    if (this.indexDirty) this.rebuildIndex();
    const envelope = cellEnvelopeForBounds(bounds);
    const result = new Map<string, SemanticBuilding>();
    for (let x = envelope.minCellX; x <= envelope.maxCellX; x += 1) {
      for (let y = envelope.minCellY; y <= envelope.maxCellY; y += 1) {
        for (const building of this.spatialIndex.get(`${x}:${y}`) ?? []) {
          const hit = building.footprint.polygons.some((polygon: { outer: readonly GeoPoint[] }) =>
            polygon.outer.some(
              (point: GeoPoint) =>
                point.longitude >= bounds.minLongitude &&
                point.longitude <= bounds.maxLongitude &&
                point.latitude >= bounds.minLatitude &&
                point.latitude <= bounds.maxLatitude
            )
          );
          if (hit) result.set(building.id, building);
        }
      }
    }
    return [...result.values()];
  }

  /** The exact production body of refreshGeneratedBuildings. */
  private compute(key: string): readonly SemanticBuilding[] | undefined {
    const roadTile = this.roadFeatures.get(key);
    if (!roadTile) return undefined;
    const bounds = this.bounds(roadTile);
    if (!bounds) return undefined;
    this.recomputes += 1;
    const localReal = this.localBuildings(bounds);
    const totalReal = this.buildings.size;
    return roadAwareFallbackBuildings(roadTile, {
      populationDensity: populationDensityFor(totalReal, roadTile.segments.length),
      realBuildingCount: localReal.length,
      realBuildings: localReal,
      maximumBuildings: localReal.length === 0 ? 96 : localReal.length < 20 ? 48 : 16,
      placementAllowed: () => true
    });
  }

  activateRoad(key: string, tile: RoadGraphTile): void {
    this.roadFeatures.set(key, tile);
    const revision = (this.roadRevisions.get(key) ?? 0) + 1;
    this.roadRevisions.set(key, revision);
    const bounds = this.bounds(tile);
    if (!bounds) return;
    this.scheduler.activateRegion({
      key,
      bounds,
      roadSegmentCount: tile.segments.length,
      roadRevision: revision
    });
    this.scheduler.applyGlobalBuildingCount(this.buildings.size);
  }

  removeRoad(key: string): void {
    this.roadFeatures.delete(key);
    this.generated.delete(key);
    this.scheduler.deactivateRegion(key);
  }

  addBuilding(building: SemanticBuilding): void {
    this.buildings.set(building.id, building);
    this.indexDirty = true;
    const extent = footprintExtent(building.footprint.polygons);
    if (extent) this.scheduler.invalidateBuildingExtent(extent);
    this.scheduler.applyGlobalBuildingCount(this.buildings.size);
  }

  removeBuilding(id: string): void {
    const building = this.buildings.get(id);
    if (!building) return;
    this.buildings.delete(id);
    this.indexDirty = true;
    const extent = footprintExtent(building.footprint.polygons);
    if (extent) this.scheduler.invalidateBuildingExtent(extent);
    this.scheduler.applyGlobalBuildingCount(this.buildings.size);
  }

  /** Drive mode B: drain only the exact dirty set, honouring certificates. */
  convergeLocal(): void {
    let guard = 0;
    for (;;) {
      const key = this.scheduler.nextDirtyKey();
      if (key === undefined) break;
      if (guard++ > 100_000) throw new Error("generated queue failed to converge");
      const open = this.scheduler.beginEvaluation(key);
      if (!open) continue;
      const output = this.compute(key);
      if (!this.scheduler.completeEvaluation(key, open.epoch, open.density)) continue;
      if (output) this.generated.set(key, output);
    }
  }

  /** Drive mode A: the old wave — recompute every active key unconditionally. */
  convergeGlobalOracle(): Map<string, readonly SemanticBuilding[]> {
    const oracle = new Map<string, readonly SemanticBuilding[]>();
    for (const key of this.roadFeatures.keys()) {
      const output = this.compute(key);
      if (output) oracle.set(key, output);
    }
    return oracle;
  }

  assertMatchesOracle(): void {
    const oracle = this.convergeGlobalOracle();
    expect(new Set(this.generated.keys())).toEqual(new Set(oracle.keys()));
    for (const [key, expected] of oracle) {
      expect(this.generated.get(key)).toEqual(expected);
    }
  }
}

function segment(id: string, lon: number, lat: number, length = 0.01): RoadSegment {
  return {
    id,
    geometry: [
      { longitude: lon, latitude: lat },
      { longitude: lon + length, latitude: lat }
    ],
    roadClass: "residential",
    sourceIds: [{ dataset: "Overture" }],
    connectorRefs: [],
    widthConfidence: "inferred-class"
  };
}

function building(id: string, lon: number, lat: number): SemanticBuilding {
  const d = 0.00004;
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: lon, latitude: lat },
            { longitude: lon + d, latitude: lat },
            { longitude: lon + d, latitude: lat + d },
            { longitude: lon, latitude: lat + d },
            { longitude: lon, latitude: lat }
          ]
        }
      ]
    },
    sources: [{ dataset: "test", confidence: 1 }],
    archetype: "residential",
    numFloors: 2,
    semanticConfidence: 1,
    roof: { shape: "flat", inferred: true }
  } as SemanticBuilding;
}

/**
 * A real footprint wide enough to blanket the frontage strip on both sides of
 * an east-west road, so the generator's overlap rejection fires for every
 * candidate. The ring deliberately carries a vertex at exactly latitude 0
 * because the road bbox is degenerate in latitude, and `buildingIntersectsBounds`
 * only counts a building when some vertex falls inside it.
 */
function blockingBuilding(id: string, lon: number): SemanticBuilding {
  const w = 0.0002;
  const h = 0.0006;
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: lon, latitude: -h },
            { longitude: lon + w, latitude: -h },
            { longitude: lon + w, latitude: h },
            { longitude: lon, latitude: h },
            { longitude: lon, latitude: 0 },
            { longitude: lon, latitude: -h }
          ]
        }
      ]
    },
    sources: [{ dataset: "test", confidence: 1 }],
    archetype: "residential",
    numFloors: 2,
    semanticConfidence: 1,
    roof: { shape: "flat", inferred: true }
  } as SemanticBuilding;
}

/** Deterministic PRNG so randomized sequences are reproducible. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe("generated region density dependency", () => {
  it("mirrors the production density formula", () => {
    expect(populationDensityFor(0, 200)).toBe(2_400);
    expect(populationDensityFor(0, 10)).toBe(0);
    expect(populationDensityFor(100, 10)).toBe(150);
    expect(populationDensityFor(1_000_000, 10)).toBe(25_000);
  });

  it("treats saturated global counts as inert", () => {
    // The dense-route case: buildings churn constantly, density never moves.
    expect(densityChangeIsInert(20_000, 900_000)).toBe(true);
    expect(densityChangeIsInert(1, 20)).toBe(true);
    // Regime crossings must invalidate.
    expect(densityChangeIsInert(20, 400)).toBe(false);
    expect(densityChangeIsInert(400, 800)).toBe(false);
    expect(densityChangeIsInert(1_000, 20_000)).toBe(false);
  });
});

describe("generated local invalidation vs global oracle", () => {
  it("converges to the oracle on a simple world", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("r:0", { segments: [segment("a", 0, 0)], connectors: [] });
    world.activateRoad("r:1", { segments: [segment("b", 0.5, 0.5)], connectors: [] });
    world.convergeLocal();
    world.assertMatchesOracle();
  });

  it("does not recompute a region for a distant building mutation", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("near", { segments: [segment("a", 0, 0)], connectors: [] });
    world.activateRoad("far", { segments: [segment("b", 40, 40)], connectors: [] });
    // Saturate density so the global term is pinned and cannot invalidate.
    for (let i = 0; i < 17_000; i += 1)
      world.buildings.set(`bulk:${i}`, building(`bulk:${i}`, 80, 80));
    world.scheduler.applyGlobalBuildingCount(world.buildings.size);
    world.convergeLocal();

    const before = world.recomputes;
    world.addBuilding(building("distant", 40.0005, 40.0005));
    world.convergeLocal();
    const touched = world.recomputes - before;

    // Only the "far" region may recompute; "near" must not be woken at all.
    expect(touched).toBe(1);
    world.assertMatchesOracle();
  });

  it("invalidates exactly at the dependency boundary", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("r", { segments: [segment("a", 0, 0)], connectors: [] });
    world.convergeLocal();
    const envelope = cellEnvelopeForBounds({
      minLongitude: 0,
      minLatitude: 0,
      maxLongitude: 0.01,
      maxLatitude: 0
    });

    // Just inside the guard ring -> must dirty.
    const insideLon = (envelope.maxCellX + 0.5) * 0.01;
    const insideLat = (envelope.maxCellY + 0.5) * 0.01;
    expect(world.scheduler.invalidateBuildingAt(insideLon, insideLat)).toBe(1);
    world.convergeLocal();

    // One cell beyond the guard ring -> must stay clean.
    const outsideLon = (envelope.maxCellX + 1.5) * 0.01;
    expect(world.scheduler.invalidateBuildingAt(outsideLon, insideLat)).toBe(0);
    expect(world.scheduler.nextDirtyKey()).toBeUndefined();
  });

  it("keeps a zero-output certificate across unrelated mutations", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("dense", { segments: [segment("a", 0, 0)], connectors: [] });
    // Dense real footprints blanket the frontage, forcing a zero generated result.
    for (let i = -1; i <= 51; i += 1) world.addBuilding(blockingBuilding(`real:${i}`, 0.0002 * i));
    // Saturate the global count so density is pinned and distant churn is inert.
    for (let i = 0; i < 17_000; i += 1)
      world.buildings.set(`bulk:${i}`, building(`bulk:${i}`, 80, 80));
    world.scheduler.applyGlobalBuildingCount(world.buildings.size);
    world.convergeLocal();
    expect(world.generated.get("dense")).toEqual([]);
    expect(world.scheduler.hasValidCertificate("dense")).toBe(true);

    const before = world.recomputes;
    world.addBuilding(building("elsewhere", 70, 70));
    world.convergeLocal();
    expect(world.recomputes).toBe(before);
    expect(world.scheduler.hasValidCertificate("dense")).toBe(true);
    world.assertMatchesOracle();
  });

  it("invalidates the certificate when a local building is removed", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("dense", { segments: [segment("a", 0, 0)], connectors: [] });
    for (let i = -1; i <= 51; i += 1) world.addBuilding(blockingBuilding(`real:${i}`, 0.0002 * i));
    world.convergeLocal();
    const before = world.recomputes;
    world.removeBuilding("real:7");
    expect(world.scheduler.nextDirtyKey()).toBe("dense");
    world.convergeLocal();
    expect(world.recomputes).toBeGreaterThan(before);
    world.assertMatchesOracle();
  });

  it("dedupes many mutations to one region into a single queue entry", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("r", { segments: [segment("a", 0, 0)], connectors: [] });
    world.convergeLocal();
    for (let i = 0; i < 100; i += 1) world.addBuilding(building(`b:${i}`, 0.0001 * i, 0.0001));
    expect(world.scheduler.dirtyKeys).toEqual(["r"]);
    const before = world.recomputes;
    world.convergeLocal();
    expect(world.recomputes - before).toBe(1);
    world.assertMatchesOracle();
  });

  it("discards a result whose dependency mutated mid-evaluation", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("r", { segments: [segment("a", 0, 0)], connectors: [] });
    world.convergeLocal();
    world.addBuilding(building("x", 0.002, 0));

    const open = world.scheduler.beginEvaluation("r");
    expect(open).toBeDefined();
    // A dependency lands while the refresh is in flight.
    world.addBuilding(building("y", 0.003, 0));
    expect(world.scheduler.completeEvaluation("r", open!.epoch, open!.density)).toBe(false);
    expect(world.scheduler.nextDirtyKey()).toBe("r");

    world.convergeLocal();
    world.assertMatchesOracle();
  });

  it("dirties a region reached only by a large building's far extent", () => {
    // The first vertex is parked well outside the region's locality envelope,
    // so first-vertex-keyed invalidation would miss this entirely. The obstacle
    // bins key on the full extent, which does reach the region, so it must dirty.
    const world = new GeneratedWorldHarness();
    world.activateRoad("r", { segments: [segment("a", 0, 0)], connectors: [] });
    world.convergeLocal();
    expect(world.scheduler.nextDirtyKey()).toBeUndefined();

    const sprawling: SemanticBuilding = {
      id: "sprawl",
      footprint: {
        type: "Polygon",
        polygons: [
          {
            outer: [
              { longitude: 0.9, latitude: 0.9 },
              { longitude: 0.9, latitude: -0.001 },
              { longitude: 0.001, latitude: -0.001 },
              { longitude: 0.001, latitude: 0.9 },
              { longitude: 0.9, latitude: 0.9 }
            ]
          }
        ]
      },
      sources: [{ dataset: "test", confidence: 1 }],
      archetype: "residential",
      numFloors: 2,
      semanticConfidence: 1,
      roof: { shape: "flat", inferred: true }
    } as SemanticBuilding;

    const firstVertex = sprawling.footprint.polygons[0].outer[0];
    expect(
      cellContainsPoint(
        cellEnvelopeForBounds({
          minLongitude: 0,
          minLatitude: 0,
          maxLongitude: 0.01,
          maxLatitude: 0
        }),
        firstVertex.longitude,
        firstVertex.latitude
      )
    ).toBe(false);

    world.addBuilding(sprawling);
    expect(world.scheduler.dirtyKeys).toEqual(["r"]);
    world.convergeLocal();
    world.assertMatchesOracle();
  });

  it("dirties only the region whose road geometry changed", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("r:0", { segments: [segment("a", 0, 0)], connectors: [] });
    world.activateRoad("r:1", { segments: [segment("b", 5, 5)], connectors: [] });
    world.convergeLocal();
    world.activateRoad("r:0", { segments: [segment("a", 0, 0, 0.02)], connectors: [] });
    expect(world.scheduler.dirtyKeys).toEqual(["r:0"]);
    world.convergeLocal();
    world.assertMatchesOracle();
  });

  it("re-registering an unchanged region does not dirty it", () => {
    // The caller owns the revision: production hands a fresh tile object per
    // activation, but an unchanged registration must be a no-op so relevance
    // churn alone cannot manufacture generated work.
    const scheduler = new GeneratedRegionScheduler();
    const registration = {
      key: "r",
      bounds: { minLongitude: 0, minLatitude: 0, maxLongitude: 0.01, maxLatitude: 0 },
      roadSegmentCount: 1,
      roadRevision: 7
    };
    scheduler.activateRegion(registration);
    expect(scheduler.dirtyKeys).toEqual(["r"]);
    scheduler.beginEvaluation("r");
    scheduler.completeEvaluation("r", 1, populationDensityFor(0, 1));
    expect(scheduler.queueDepth).toBe(0);

    scheduler.activateRegion(registration);
    expect(scheduler.queueDepth).toBe(0);

    scheduler.activateRegion({ ...registration, roadRevision: 8 });
    expect(scheduler.dirtyKeys).toEqual(["r"]);
  });

  it("drops all state when a region is deactivated", () => {
    const world = new GeneratedWorldHarness();
    world.activateRoad("r", { segments: [segment("a", 0, 0)], connectors: [] });
    world.convergeLocal();
    expect(world.scheduler.telemetry().dependencySubscriptions).toBeGreaterThan(0);
    world.removeRoad("r");
    expect(world.scheduler.activeRegionCount).toBe(0);
    expect(world.scheduler.telemetry().dependencySubscriptions).toBe(0);
    expect(world.scheduler.queueDepth).toBe(0);
    // A mutation in the old envelope must not resurrect anything.
    expect(world.scheduler.invalidateBuildingAt(0, 0)).toBe(0);
  });

  it("matches the oracle across randomized mutation sequences", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const random = rng(seed);
      const world = new GeneratedWorldHarness();
      for (let i = 0; i < 4; i += 1) {
        world.activateRoad(`r:${i}`, {
          segments: [segment(`s:${i}`, i * 0.02, 0)],
          connectors: []
        });
      }
      const ids: string[] = [];
      for (let step = 0; step < 40; step += 1) {
        const roll = random();
        if (roll < 0.55) {
          const id = `b:${seed}:${step}`;
          ids.push(id);
          world.addBuilding(building(id, random() * 0.08, (random() - 0.5) * 0.004));
        } else if (roll < 0.75 && ids.length > 0) {
          const index = Math.floor(random() * ids.length);
          world.removeBuilding(ids[index]);
          ids.splice(index, 1);
        } else if (roll < 0.9) {
          const i = Math.floor(random() * 4);
          world.activateRoad(`r:${i}`, {
            segments: [segment(`s:${i}`, i * 0.02, 0, 0.008 + random() * 0.006)],
            connectors: []
          });
        } else {
          const i = Math.floor(random() * 4);
          if (world.roadFeatures.has(`r:${i}`)) world.removeRoad(`r:${i}`);
        }
        if (random() < 0.4) world.convergeLocal();
      }
      world.convergeLocal();
      world.assertMatchesOracle();
    }
  });
});
