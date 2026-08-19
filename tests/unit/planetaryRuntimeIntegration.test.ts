import { describe, expect, it } from "vitest";
import {
  adaptPlanetaryBuildingTile,
  adaptPlanetaryRoadTile
} from "../../src/world/semantic/PlanetaryTileAdapter";
import { computeRouteWarmDemand } from "../../src/world/semantic/RouteWarmPredictor";
import {
  spawnNearFieldAddresses,
  warmSpawnWorld
} from "../../src/world/semantic/SpawnWorldCoordinator";
import { WorldTileAvailability } from "../../src/world/semantic/WorldTileAvailability";
import { isPavedTransport } from "../../src/cesium/SemanticCivilizationSystem";
import { semanticTileKey, webMercatorTileFor } from "../../src/world/semantic/SemanticWorld";

const EGLL = { latitude: 51.47, longitude: -0.4543 };
const EHRD = { latitude: 51.9569, longitude: 4.4372 };

function roadEnvelope(features: unknown[], connectors: unknown[] = []) {
  return {
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind: "roads" as const,
    address: { z: 13, x: 4084, y: 2722 },
    overtureRelease: "2026-07-22.0",
    generatedAt: "2026-08-17T00:00:00Z",
    features,
    connectors
  };
}

describe("planetary tile adapter", () => {
  it("translates a compiler road feature into a runtime graph tile", () => {
    const [tile] = adaptPlanetaryRoadTile(
      roadEnvelope(
        [
          {
            id: "seg-1",
            kind: "road",
            subtype: "road",
            class: "residential",
            connectors: ["c1", "c2"],
            geometry: {
              type: "LineString",
              coordinates: [
                [-0.49, 51.545],
                [-0.4901, 51.5451]
              ]
            },
            source: [{ dataset: "OpenStreetMap", recordId: "w1" }]
          }
        ],
        [{ id: "c1", geometry: { type: "Point", coordinates: [-0.49, 51.545] } }]
      ) as never
    );
    expect(tile.segments).toHaveLength(1);
    expect(tile.segments[0].id).toBe("seg-1");
    expect(tile.segments[0].roadClass).toBe("residential");
    expect(tile.segments[0].geometry).toEqual([
      { longitude: -0.49, latitude: 51.545 },
      { longitude: -0.4901, latitude: 51.5451 }
    ]);
    expect(tile.segments[0].connectorRefs.map((r) => r.connectorId)).toEqual(["c1", "c2"]);
    expect(tile.connectors).toEqual([{ id: "c1", longitude: -0.49, latitude: 51.545 }]);
  });

  it("maps an unrecognised class to unknown rather than dropping the segment", () => {
    const [tile] = adaptPlanetaryRoadTile(
      roadEnvelope([
        {
          id: "seg-2",
          subtype: "road",
          class: "not-a-real-class",
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 51],
              [0.001, 51.001]
            ]
          }
        }
      ]) as never
    );
    expect(tile.segments).toHaveLength(1);
    expect(tile.segments[0].roadClass).toBe("unknown");
  });

  it("skips a degenerate geometry instead of emitting an unusable segment", () => {
    const [tile] = adaptPlanetaryRoadTile(
      roadEnvelope([
        { id: "bad", subtype: "road", geometry: { type: "LineString", coordinates: [[0, 51]] } },
        { id: "none", subtype: "road", geometry: null }
      ]) as never
    );
    expect(tile.segments).toHaveLength(0);
  });

  it("keeps ferry identity in the graph but out of the pavement renderer", () => {
    const [tile] = adaptPlanetaryRoadTile(
      roadEnvelope([
        {
          id: "ferry-1",
          subtype: "water",
          class: null,
          geometry: {
            type: "LineString",
            coordinates: [
              [1.2, 50.95],
              [1.4, 51.05]
            ]
          }
        },
        {
          id: "road-1",
          subtype: "road",
          class: "primary",
          geometry: {
            type: "LineString",
            coordinates: [
              [1.2, 50.95],
              [1.21, 50.96]
            ]
          }
        }
      ]) as never
    );
    // Both survive into the semantic graph...
    expect(tile.segments.map((s) => s.id)).toEqual(["ferry-1", "road-1"]);
    expect(tile.segments[0].transportSubtype).toBe("water");
    // ...but only the road is drawn as pavement.
    expect(tile.segments.filter(isPavedTransport).map((s) => s.id)).toEqual(["road-1"]);
  });

  it("treats a regional-pack segment with no subtype as pavement", () => {
    expect(isPavedTransport({ transportSubtype: undefined } as never)).toBe(true);
    expect(isPavedTransport({ transportSubtype: "rail" } as never)).toBe(false);
  });

  it("translates building footprints including holes", () => {
    const [tile] = adaptPlanetaryBuildingTile({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "buildings",
      address: { z: 13, x: 4084, y: 2722 },
      overtureRelease: "2026-07-22.0",
      generatedAt: "2026-08-17T00:00:00Z",
      features: [
        {
          id: "b1",
          class: "office",
          height: 42,
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 51],
                [0, 51.001],
                [0.001, 51.001],
                [0.001, 51],
                [0, 51]
              ]
            ]
          }
        }
      ]
    } as never);
    expect(tile.buildings).toHaveLength(1);
    expect(tile.buildings[0].heightMeters).toBe(42);
    expect(tile.buildings[0].archetype).toBe("office");
    expect(tile.buildings[0].footprint.polygons[0].outer.length).toBeGreaterThanOrEqual(4);
  });

  it("decodes a valid READY-empty envelope to an empty graph tile", () => {
    const [roads] = adaptPlanetaryRoadTile(roadEnvelope([]) as never);
    expect(roads.segments).toEqual([]);
    expect(roads.connectors).toEqual([]);
  });
});

describe("route warm prediction", () => {
  const base = {
    ...EGLL,
    groundSpeedMetersPerSecond: 220,
    destinationLatitude: EHRD.latitude,
    destinationLongitude: EHRD.longitude
  };

  it("always demands the aircraft's own near-field", () => {
    const demand = computeRouteWarmDemand(
      { ...EGLL, groundSpeedMetersPerSecond: 0 },
      { zoom: 13 }
    );
    const here = semanticTileKey(webMercatorTileFor(EGLL.latitude, EGLL.longitude, 13));
    expect(demand.some((entry) => semanticTileKey(entry.address) === here)).toBe(true);
    expect(demand.every((entry) => entry.tier === "P0")).toBe(true);
  });

  it("does not predict a corridor while stationary on the ramp", () => {
    const parked = computeRouteWarmDemand(
      { ...base, groundSpeedMetersPerSecond: 0 },
      { zoom: 13 }
    );
    // Only the near-field ring and the destination neighbourhood, no forward
    // corridor the aircraft has given no evidence it will fly.
    expect(parked.some((entry) => entry.tier === "P1")).toBe(false);
  });

  it("warms forward along the flown track once moving", () => {
    const demand = computeRouteWarmDemand({ ...base, headingDegrees: 90 }, { zoom: 13 });
    const tiers = new Set(demand.map((entry) => entry.tier));
    expect(tiers.has("P0")).toBe(true);
    expect(tiers.has("P1")).toBe(true);
    const destination = semanticTileKey(
      webMercatorTileFor(EHRD.latitude, EHRD.longitude, 13)
    );
    expect(demand.some((entry) => semanticTileKey(entry.address) === destination)).toBe(true);
  });

  it("never projects past the destination", () => {
    const demand = computeRouteWarmDemand(
      { ...base, headingDegrees: 68, groundSpeedMetersPerSecond: 900 },
      { zoom: 13 }
    );
    // At 900 m/s the 30-minute horizon is far beyond Rotterdam. Forward reach is
    // clamped to the remaining distance, so warming never runs past arrival
    // while the approach itself is still cold.
    const destinationX = webMercatorTileFor(EHRD.latitude, EHRD.longitude, 13).x;
    for (const entry of demand) {
      expect(entry.address.x).toBeLessThanOrEqual(destinationX + 4);
    }
  });

  it("de-duplicates addresses and keeps the nearest tier", () => {
    const demand = computeRouteWarmDemand(base, { zoom: 13 });
    const keys = demand.map((entry) => semanticTileKey(entry.address));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("stays bounded rather than demanding the whole corridor", () => {
    const demand = computeRouteWarmDemand(base, { zoom: 13, maximumDemand: 64 });
    expect(demand.length).toBeLessThanOrEqual(64);
    // Truncation sheds far speculation, never the ground under the aircraft.
    expect(demand.filter((entry) => entry.tier === "P0").length).toBe(9);
  });

  it("re-derives from the new destination when the route changes", () => {
    const toRotterdam = computeRouteWarmDemand({ ...base, headingDegrees: 68 }, { zoom: 13 });
    const toParis = computeRouteWarmDemand(
      {
        ...base,
        headingDegrees: 160,
        destinationLatitude: 49.0097,
        destinationLongitude: 2.5479
      },
      { zoom: 13 }
    );
    const rotterdamKeys = new Set(toRotterdam.map((e) => semanticTileKey(e.address)));
    const parisKeys = new Set(toParis.map((e) => semanticTileKey(e.address)));
    expect([...parisKeys].some((key) => !rotterdamKeys.has(key))).toBe(true);
  });

  it("falls back to heading when no destination is set", () => {
    const demand = computeRouteWarmDemand(
      { ...EGLL, groundSpeedMetersPerSecond: 200, headingDegrees: 90 },
      { zoom: 13 }
    );
    const here = webMercatorTileFor(EGLL.latitude, EGLL.longitude, 13);
    // Flying due east must warm tiles east of the aircraft.
    expect(demand.some((entry) => entry.address.x > here.x)).toBe(true);
  });
});

describe("spawn near-field gate", () => {
  function availabilityServing(states: Record<string, string>, latencyMs = 0) {
    return new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 128 },
      worldRevision: "jl-overture-2026-07-22.0-c1",
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          tiles: { kind: string; z: number; x: number; y: number }[];
        };
        if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
        return {
          ok: true,
          json: async () => ({
            worldRevision: "jl-overture-2026-07-22.0-c1",
            tiles: body.tiles.map((tile) => ({
              ...tile,
              state: states[`${tile.kind}:${tile.z}/${tile.x}/${tile.y}`] ?? "READY"
            }))
          })
        };
      }) as unknown as typeof fetch
    });
  }

  it("waits for one ring, not the route", () => {
    const addresses = spawnNearFieldAddresses(EGLL.latitude, EGLL.longitude, 13);
    expect(addresses).toHaveLength(9);
  });

  it("reports ready when the near-field resolves", async () => {
    const result = await warmSpawnWorld({
      ...EGLL,
      zoom: 13,
      availability: availabilityServing({})
    });
    expect(result.outcome).toBe("ready");
    expect(result.ready).toBe(18);
    expect(result.missing).toBe(0);
  });

  it("degrades rather than blocking when the service is slow", async () => {
    const result = await warmSpawnWorld({
      ...EGLL,
      zoom: 13,
      availability: availabilityServing({}, 200),
      timeoutMs: 20
    });
    expect(result.outcome).toBe("degraded");
    expect(result.reason).toContain("did not resolve");
  });

  it("returns immediately when the level has no coverage", async () => {
    const here = webMercatorTileFor(EGLL.latitude, EGLL.longitude, 13);
    const unsupported: Record<string, string> = {};
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (const kind of ["roads", "buildings"]) {
          unsupported[`${kind}:13/${here.x + dx}/${here.y + dy}`] = "UNSUPPORTED";
        }
      }
    }
    const result = await warmSpawnWorld({
      ...EGLL,
      zoom: 13,
      availability: availabilityServing(unsupported)
    });
    expect(result.outcome).toBe("unsupported");
  });
});

describe("graph streamer coverage wiring", () => {
  const globalManifest = {
    schemaVersion: 1,
    tileFormatVersion: 1,
    overtureRelease: "2026-07-22.0",
    overtureSchemaVersion: "1.11.0",
    generatedAt: "2026-08-19T00:00:00Z",
    tileAddressing: "web-mercator-zxy" as const,
    availableLevels: [13],
    supportedLevels: [13],
    themes: ["transportation", "buildings"] as const,
    coverageMode: "global-addressable" as const,
    worldRevision: "jl-overture-2026-07-22.0-c1",
    roads: { template: "https://world.test/roads/{z}/{x}/{y}.jlst", format: "jlst" as const },
    buildings: {
      template: "https://world.test/buildings/{z}/{x}/{y}.jlst",
      format: "jlst" as const
    },
    availability: { url: "https://world.test/availability", maximumBatch: 128 },
    attribution: []
  };

  it("carries the manifest's coverage mode into the tile streamer", async () => {
    const { RoadGraphStreamer } = await import("../../src/world/roads/RoadGraphStreamer");
    const streamer = new RoadGraphStreamer(globalManifest as never);
    // Before Stage 3A the graph streamers never forwarded coverageMode, so a
    // global manifest silently ran with indexed-static 404-is-permanent
    // semantics and every not-yet-compiled tile was negative-cached forever.
    expect((streamer as never as { streamer: { options: { coverageMode: string } } }).streamer
      .options.coverageMode).toBe("global-addressable");
    streamer.destroy();
  });

  it("leaves an indexed pack on indexed-static semantics", async () => {
    const { RoadGraphStreamer } = await import("../../src/world/roads/RoadGraphStreamer");
    const indexed = {
      ...globalManifest,
      coverageMode: undefined,
      availability: undefined,
      worldRevision: undefined
    };
    const streamer = new RoadGraphStreamer(indexed as never);
    expect((streamer as never as { streamer: { options: { coverageMode: string } } }).streamer
      .options.coverageMode).toBe("indexed-static");
    // And it must not translate: regional packs already ship the runtime shape.
    expect((streamer as never as { streamer: { options: { adaptEnvelope?: unknown } } }).streamer
      .options.adaptEnvelope).toBeUndefined();
    streamer.destroy();
  });

  it("adapts planetary envelopes only under global coverage", async () => {
    const { RoadGraphStreamer } = await import("../../src/world/roads/RoadGraphStreamer");
    const streamer = new RoadGraphStreamer(globalManifest as never);
    expect((streamer as never as { streamer: { options: { adaptEnvelope?: unknown } } }).streamer
      .options.adaptEnvelope).toBeTypeOf("function");
    streamer.destroy();
  });
});
