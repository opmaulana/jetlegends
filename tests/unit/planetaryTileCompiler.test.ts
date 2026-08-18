import { describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import { PlanetaryTileCompiler, owningTileFor, representativePoint } from "../../scripts/world/planetary-tile-compiler.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { semanticTileBoundsFor, webMercatorTileFor } from "../../scripts/world/tile-address.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { decodeSemanticTile } from "../../scripts/world/jlst.mjs";

const RELEASE = "2026-07-22.0";
const REVISION = "jl-overture-2026-07-22.0-c1";
const Z = 13;

/** Two horizontally adjacent tiles near Heathrow. */
const TILE_A = webMercatorTileFor(51.47, -0.4543, Z);
const TILE_B = { z: Z, x: TILE_A.x + 1, y: TILE_A.y };

function bboxOf(longitude: number, latitude: number, span = 0.0004) {
  return {
    xmin: longitude - span,
    xmax: longitude + span,
    ymin: latitude - span,
    ymax: latitude + span
  };
}

/** Centre longitude/latitude of a tile, for placing fixtures precisely. */
function centreOf(address: { z: number; x: number; y: number }) {
  const bounds = semanticTileBoundsFor(address);
  return {
    longitude: (bounds.west + bounds.east) / 2,
    latitude: (bounds.south + bounds.north) / 2
  };
}

const centreA = centreOf(TILE_A);
const centreB = centreOf(TILE_B);
/** Longitude of the shared edge between A and B. */
const edgeLongitude = semanticTileBoundsFor(TILE_A).east;

interface Fixture {
  segments: Record<string, unknown>[];
  connectors: Record<string, unknown>[];
  buildings: Record<string, unknown>[];
  parts: Record<string, unknown>[];
}

function buildFixture(): Fixture {
  const point = (lon: number, lat: number) =>
    JSON.stringify({ type: "Point", coordinates: [lon, lat] });
  const line = (coords: number[][]) => JSON.stringify({ type: "LineString", coordinates: coords });
  const polygon = (lon: number, lat: number, span = 0.0003) =>
    JSON.stringify({
      type: "Polygon",
      coordinates: [
        [
          [lon - span, lat - span],
          [lon + span, lat - span],
          [lon + span, lat + span],
          [lon - span, lat + span],
          [lon - span, lat - span]
        ]
      ]
    });

  return {
    connectors: [
      { id: "conn-a", sources: [], bbox: bboxOf(centreA.longitude, centreA.latitude), geometry_json: point(centreA.longitude, centreA.latitude) },
      { id: "conn-edge", sources: [], bbox: bboxOf(edgeLongitude, centreA.latitude), geometry_json: point(edgeLongitude, centreA.latitude) },
      { id: "conn-b", sources: [], bbox: bboxOf(centreB.longitude, centreB.latitude), geometry_json: point(centreB.longitude, centreB.latitude) }
    ],
    segments: [
      // Wholly inside A.
      {
        id: "seg-a",
        class: "residential",
        connectors: [{ connector_id: "conn-a" }, { connector_id: "conn-edge" }],
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude),
        geometry_json: line([
          [centreA.longitude, centreA.latitude],
          [edgeLongitude, centreA.latitude]
        ])
      },
      // Crosses the A/B boundary; its midpoint sits in B, so B owns it.
      {
        id: "seg-crossing",
        class: "motorway",
        connectors: [{ connector_id: "conn-edge" }, { connector_id: "conn-b" }],
        sources: [],
        bbox: {
          xmin: edgeLongitude - 0.0002,
          xmax: centreB.longitude,
          ymin: centreA.latitude - 0.0002,
          ymax: centreA.latitude + 0.0002
        },
        geometry_json: line([
          [edgeLongitude - 0.0002, centreA.latitude],
          [centreB.longitude, centreB.latitude]
        ])
      },
      // Wholly inside B.
      {
        id: "seg-b",
        class: "residential",
        connectors: [{ connector_id: "conn-b" }],
        sources: [],
        bbox: bboxOf(centreB.longitude, centreB.latitude),
        geometry_json: line([
          [centreB.longitude, centreB.latitude],
          [centreB.longitude + 0.0002, centreB.latitude]
        ])
      },
      // References a connector that does not exist in the source at all.
      {
        id: "seg-dangling",
        class: "service",
        connectors: [{ connector_id: "conn-missing" }],
        sources: [],
        bbox: bboxOf(centreA.longitude + 0.0006, centreA.latitude),
        geometry_json: line([
          [centreA.longitude + 0.0006, centreA.latitude],
          [centreA.longitude + 0.0008, centreA.latitude]
        ])
      }
    ],
    buildings: [
      {
        id: "bld-a",
        class: "residential",
        height: 12,
        num_floors: 3,
        has_parts: true,
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude, 0.0003),
        geometry_json: polygon(centreA.longitude, centreA.latitude)
      },
      // Straddles the boundary. Its midpoint decides the single owner.
      {
        id: "bld-straddle",
        class: "commercial",
        height: 30,
        sources: [],
        bbox: {
          xmin: edgeLongitude - 0.0004,
          xmax: edgeLongitude + 0.0004,
          ymin: centreA.latitude - 0.0002,
          ymax: centreA.latitude + 0.0002
        },
        geometry_json: polygon(edgeLongitude, centreA.latitude, 0.0004)
      },
      {
        id: "bld-b",
        class: "industrial",
        height: 8,
        sources: [],
        bbox: bboxOf(centreB.longitude, centreB.latitude, 0.0003),
        geometry_json: polygon(centreB.longitude, centreB.latitude)
      }
    ],
    parts: [
      {
        id: "part-a1",
        building_id: "bld-a",
        height: 6,
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude, 0.0002),
        geometry_json: polygon(centreA.longitude, centreA.latitude, 0.0002)
      },
      {
        id: "part-a2",
        building_id: "bld-a",
        height: 12,
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude, 0.00015),
        geometry_json: polygon(centreA.longitude, centreA.latitude, 0.00015)
      }
    ]
  };
}

/**
 * A reader that serves the fixture through the same streaming contract as the
 * real one, so ownership and determinism are exercised without the network.
 */
function fixtureReader(fixture: Fixture) {
  const calls: { selection: string; bounds: object }[] = [];
  const bySelection: Record<string, Record<string, unknown>[]> = {
    segment: fixture.segments,
    connector: fixture.connectors,
    building: fixture.buildings,
    building_part: fixture.parts
  };
  return {
    calls,
    stats: { mode: "fixture" },
    async streamSelection({
      selection,
      bounds,
      onRecord
    }: {
      selection: string;
      bounds: { west: number; east: number; south: number; north: number };
      onRecord: (record: unknown, index: number) => void | Promise<void>;
    }) {
      calls.push({ selection, bounds });
      const rows = bySelection[selection] ?? [];
      let index = 0;
      for (const row of rows) {
        // Same four-sided bbox candidate filter the SQL applies.
        const bbox = row.bbox as { xmin: number; xmax: number; ymin: number; ymax: number };
        if (
          bbox.xmin <= bounds.east &&
          bbox.xmax >= bounds.west &&
          bbox.ymin <= bounds.north &&
          bbox.ymax >= bounds.south
        ) {
          index += 1;
          await onRecord(row, index);
        }
      }
      return { records: index, scratchBytes: 0, durationMs: 0 };
    }
  };
}

function compilerFor(fixture: Fixture) {
  return new PlanetaryTileCompiler({
    reader: fixtureReader(fixture),
    release: RELEASE,
    worldRevision: REVISION,
    scratchDir: "tmp/world-scratch-test"
  });
}

interface CompiledTile {
  kind: string;
  address: { z: number; x: number; y: number };
  bytes: Uint8Array;
  digest: string;
  featureCount: number;
  connectorCount?: number;
  missingConnectorRefs?: number;
  publishable?: boolean;
  unpublishableReason?: string | null;
}

function tileOf(tiles: CompiledTile[], kind: string, x: number) {
  return tiles.find((tile) => tile.kind === kind && tile.address.x === x)!;
}

describe("planetary tile compiler — ownership", () => {
  it("anchors ownership on the feature itself, preferring a real vertex", () => {
    expect(representativePoint(bboxOf(10, 20))).toEqual({ longitude: 10, latitude: 20 });
    const owner = owningTileFor(bboxOf(centreA.longitude, centreA.latitude), Z);
    expect(owner).toEqual({ z: TILE_A.z, x: TILE_A.x, y: TILE_A.y });
  });

  it("gives a boundary-straddling building exactly one authoritative tile", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });

    const a = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    const b = decodeSemanticTile(tileOf(tiles, "buildings", TILE_B.x).bytes, "buildings");
    type Bld = { id: string; authoritative?: boolean; authorityTile?: string };
    const straddle = [...a.features, ...b.features].filter(
      (feature: Bld) => feature.id === "bld-straddle"
    ) as Bld[];

    // Seam continuity: the footprint is present in both tiles it covers, so the
    // building is still drawn when the tile that owns it is not resident.
    expect(straddle).toHaveLength(2);

    // Identity: exactly one instance is authoritative, so only one enters the
    // building identity system — no duplicate mesh, no double-lit footprint.
    expect(straddle.filter((feature) => feature.authoritative === true)).toHaveLength(1);
    expect(straddle.filter((feature) => feature.authoritative === false)).toHaveLength(1);

    // Both fragments keep the SAME Overture id and agree on the owning tile;
    // per-tile replacement ids are never invented.
    expect(new Set(straddle.map((feature) => feature.authorityTile)).size).toBe(1);
  });

  it("gives a boundary-crossing road one authority but geometry in every tile it enters", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({ targets: [TILE_A, TILE_B] });

    const a = decodeSemanticTile(tileOf(tiles, "roads", TILE_A.x).bytes, "roads");
    const b = decodeSemanticTile(tileOf(tiles, "roads", TILE_B.x).bytes, "roads");
    type Road = { id: string; authoritative?: boolean };
    const crossing = [...a.features, ...b.features].filter(
      (feature: Road) => feature.id === "seg-crossing"
    ) as Road[];

    // Continuity: the centreline enters both tiles, so both carry the geometry.
    // Without this, flying over one tile while its neighbour is not resident
    // leaves a hole in the road network at every boundary.
    expect(crossing).toHaveLength(2);

    // Identity: exactly one of those copies is authoritative, so RoadGraph gains
    // no duplicate edge and the road is not double-rendered.
    expect(crossing.filter((feature) => feature.authoritative === true)).toHaveLength(1);
    expect(crossing.filter((feature) => feature.authoritative === false)).toHaveLength(1);

    // Within a single tile an id still appears at most once.
    for (const tile of [a, b]) {
      const ids = tile.features.map((feature: Road) => feature.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("never emits the same building twice as authoritative", async () => {
    // Coverage may repeat geometry; authority may not repeat identity.
    const { tiles } = await compilerFor(buildFixture()).compileCluster({ targets: [TILE_A, TILE_B] });
    const authoritative = [TILE_A, TILE_B].flatMap((target) => {
      const tile = tileOf(tiles, "buildings", target.x);
      return tile
        ? decodeSemanticTile(tile.bytes, "buildings")
            .features.filter((f: { authoritative?: boolean }) => f.authoritative !== false)
            .map((f: { id: string }) => f.id)
        : [];
    });
    expect(new Set(authoritative).size).toBe(authoritative.length);
  });

  it("preserves stable Overture ids rather than reassigning per tile", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({ targets: [TILE_A, TILE_B] });
    const buildings = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    for (const feature of buildings.features) {
      expect(feature.id).toMatch(/^bld-/);
    }
  });

  it("keeps building parts with their building", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({ targets: [TILE_A, TILE_B] });
    const a = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    const withParts = a.features.find((f: { id: string }) => f.id === "bld-a");

    expect(withParts.parts).toHaveLength(2);
    // Deterministic order, not stream arrival order.
    expect(withParts.parts.map((p: { id: string }) => p.id)).toEqual(["part-a1", "part-a2"]);
  });
});

describe("planetary tile compiler — connector closure", () => {
  it("ships every referenced connector with the owning tile", async () => {
    const { tiles, report } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });

    const a = decodeSemanticTile(tileOf(tiles, "roads", TILE_A.x).bytes, "roads");
    const connectorIds = a.connectors.map((c: { id: string }) => c.id);
    const segA = a.features.find((f: { id: string }) => f.id === "seg-a");

    // seg-a's connectors travel with the tile even though conn-edge sits on the
    // boundary, so RoadGraph can join across it without inventing a node.
    for (const referenced of segA.connectors) {
      expect(connectorIds).toContain(referenced);
    }
    expect(report.connectorRefs).toBeGreaterThan(0);
  });

  it("counts a genuinely dangling connector reference rather than hiding it", async () => {
    const { report } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });
    // seg-dangling references a connector absent from the source entirely.
    expect(report.missingConnectorRefs).toBe(1);
  });

  it("reports missingConnectorRefs of zero when topology is complete", async () => {
    const fixture = buildFixture();
    fixture.segments = fixture.segments.filter((s) => s.id !== "seg-dangling");
    const { report } = await compilerFor(fixture).compileCluster({ targets: [TILE_A, TILE_B] });

    expect(report.missingConnectorRefs).toBe(0);
    expect(report.connectorRefs).toBeGreaterThan(0);
  });
});

describe("planetary tile compiler — determinism across build shape", () => {
  it("produces the same digest alone, in a cluster, and on repeat", async () => {
    // The decisive property: the cache must not care whether a tile was requested
    // by itself or alongside its neighbours.
    const alone = await compilerFor(buildFixture()).compileTile({ z: Z, x: TILE_A.x, y: TILE_A.y });
    const clustered = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });
    const again = await compilerFor(buildFixture()).compileTile({ z: Z, x: TILE_A.x, y: TILE_A.y });

    for (const kind of ["roads", "buildings"]) {
      const soloDigest = tileOf(alone.tiles, kind, TILE_A.x).digest;
      const clusterDigest = tileOf(clustered.tiles, kind, TILE_A.x).digest;
      const repeatDigest = tileOf(again.tiles, kind, TILE_A.x).digest;

      expect(soloDigest, `${kind} alone vs clustered`).toBe(clusterDigest);
      expect(soloDigest, `${kind} alone vs repeat`).toBe(repeatDigest);
      expect(soloDigest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("is unaffected by the order records arrive in", async () => {
    const forward = buildFixture();
    const reversed = buildFixture();
    reversed.segments.reverse();
    reversed.buildings.reverse();
    reversed.parts.reverse();
    reversed.connectors.reverse();

    const a = await compilerFor(forward).compileCluster({ targets: [TILE_A, TILE_B] });
    const b = await compilerFor(reversed).compileCluster({ targets: [TILE_A, TILE_B] });

    for (const kind of ["roads", "buildings"]) {
      expect(tileOf(a.tiles, kind, TILE_A.x).digest).toBe(tileOf(b.tiles, kind, TILE_A.x).digest);
      expect(tileOf(a.tiles, kind, TILE_B.x).digest).toBe(tileOf(b.tiles, kind, TILE_B.x).digest);
    }
  });

  it("emits tiles whose declared address matches the target", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({ targets: [TILE_A, TILE_B] });
    for (const tile of tiles) {
      const envelope = decodeSemanticTile(tile.bytes, tile.kind);
      expect(envelope.address).toEqual(tile.address);
      expect(envelope.overtureRelease).toBe(RELEASE);
    }
  });

  it("reads the cluster once rather than once per tile", async () => {
    const fixture = buildFixture();
    const reader = fixtureReader(fixture);
    const compiler = new PlanetaryTileCompiler({
      reader,
      release: RELEASE,
      worldRevision: REVISION,
      scratchDir: "tmp/world-scratch-test"
    });

    await compiler.compileCluster({ targets: [TILE_A, TILE_B] });

    // Four selections total (connector, segment, building, building_part) for the
    // whole cluster — not four per target tile.
    expect(reader.calls).toHaveLength(4);
    expect(reader.calls.map((call) => call.selection).sort()).toEqual([
      "building",
      "building_part",
      "connector",
      "segment"
    ]);
  });

  it("refuses a cluster spanning multiple zoom levels", async () => {
    await expect(
      compilerFor(buildFixture()).compileCluster({
        targets: [TILE_A, { z: 14, x: 1, y: 1 }]
      })
    ).rejects.toThrow(/single zoom level/);
  });
});
