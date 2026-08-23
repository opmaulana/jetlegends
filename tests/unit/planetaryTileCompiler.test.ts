import { describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import * as planetaryCompiler from "../../scripts/world/planetary-tile-compiler.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { semanticTileBoundsFor, webMercatorTileFor } from "../../scripts/world/tile-address.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { decodeSemanticTile } from "../../scripts/world/jlst.mjs";
import { adaptPlanetaryBuildingTile } from "../../src/world/semantic/PlanetaryTileAdapter";

const { PlanetaryTileCompiler, owningTileFor, representativePoint } = planetaryCompiler;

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
      {
        id: "conn-a",
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude),
        geometry_json: point(centreA.longitude, centreA.latitude)
      },
      {
        id: "conn-edge",
        sources: [],
        bbox: bboxOf(edgeLongitude, centreA.latitude),
        geometry_json: point(edgeLongitude, centreA.latitude)
      },
      {
        id: "conn-b",
        sources: [],
        bbox: bboxOf(centreB.longitude, centreB.latitude),
        geometry_json: point(centreB.longitude, centreB.latitude)
      }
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

function urbanCompilerFor(fixture: Fixture) {
  return new PlanetaryTileCompiler({
    reader: fixtureReader(fixture),
    release: RELEASE,
    worldRevision: "jl-overture-2026-07-22.0-c2",
    compilerVersion: "c2",
    urbanMode: "compiled-basic",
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

    // Identity: exactly one copy is authoritative, so the semantic graph/index
    // can select one owner even though U1 leaves tile-local rendering unchanged.
    expect(straddle.filter((feature) => feature.authoritative === true)).toHaveLength(1);
    expect(straddle.filter((feature) => feature.authoritative === false)).toHaveLength(1);

    // Both fragments keep the SAME Overture id and agree on the owning tile;
    // per-tile replacement ids are never invented.
    expect(new Set(straddle.map((feature) => feature.authorityTile)).size).toBe(1);
  });

  it("gives a boundary-crossing road one authority but geometry in every tile it enters", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });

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
    const { tiles } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });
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
    const { tiles } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });
    const buildings = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    for (const feature of buildings.features) {
      expect(feature.id).toMatch(/^bld-/);
    }
  });

  it("keeps building parts with their building", async () => {
    const { tiles } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });
    const a = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    const withParts = a.features.find((f: { id: string }) => f.id === "bld-a");

    expect(withParts.parts).toHaveLength(2);
    // Deterministic order, not stream arrival order.
    expect(withParts.parts.map((p: { id: string }) => p.id)).toEqual(["part-a1", "part-a2"]);
  });

  it("carries the complete c2 part closure with every parent coverage copy", async () => {
    const fixture = buildFixture();
    const partLongitude = edgeLongitude + 0.0002;
    fixture.parts.push({
      id: "part-straddle-in-b",
      building_id: "bld-straddle",
      height: 20,
      sources: [],
      bbox: bboxOf(partLongitude, centreA.latitude, 0.00015),
      geometry_json: JSON.stringify({
        type: "Polygon",
        coordinates: [
          [
            [partLongitude - 0.00015, centreA.latitude - 0.00015],
            [partLongitude + 0.00015, centreA.latitude - 0.00015],
            [partLongitude + 0.00015, centreA.latitude + 0.00015],
            [partLongitude - 0.00015, centreA.latitude + 0.00015],
            [partLongitude - 0.00015, centreA.latitude - 0.00015]
          ]
        ]
      })
    });
    const { tiles } = await urbanCompilerFor(fixture).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });
    const a = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    const b = decodeSemanticTile(tileOf(tiles, "buildings", TILE_B.x).bytes, "buildings");
    const parentA = a.features.find((feature: { id: string }) => feature.id === "bld-straddle");
    const parentB = b.features.find((feature: { id: string }) => feature.id === "bld-straddle");
    expect(parentA.parts.map((part: { id: string }) => part.id)).toContain("part-straddle-in-b");
    expect(parentB.parts.map((part: { id: string }) => part.id)).toContain("part-straddle-in-b");
    expect(parentA.parts).toEqual(parentB.parts);
  });

  it("keeps c2 coverage copies semantically identical to their authoritative parent", async () => {
    const fixture = buildFixture();
    fixture.parts.push({
      id: "part-straddle",
      building_id: "bld-straddle",
      height: 18,
      sources: [],
      bbox: bboxOf(edgeLongitude, centreA.latitude, 0.00005),
      geometry_json: JSON.stringify({
        type: "Polygon",
        coordinates: [
          [
            [edgeLongitude - 0.00005, centreA.latitude - 0.00005],
            [edgeLongitude + 0.00005, centreA.latitude - 0.00005],
            [edgeLongitude + 0.00005, centreA.latitude + 0.00005],
            [edgeLongitude - 0.00005, centreA.latitude + 0.00005],
            [edgeLongitude - 0.00005, centreA.latitude - 0.00005]
          ]
        ]
      })
    });
    const { tiles, report } = await urbanCompilerFor(fixture).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });
    const copies = [TILE_A, TILE_B].map((target) => {
      const envelope = decodeSemanticTile(tileOf(tiles, "buildings", target.x).bytes, "buildings");
      return envelope.features.find((feature: { id: string }) => feature.id === "bld-straddle");
    });
    expect(copies.every((copy) => copy.parts?.[0]?.id === "part-straddle")).toBe(true);
    expect(copies[0].urban).toEqual(copies[1].urban);
    expect(report.coverageParts).toBeGreaterThan(0);
  });
});

describe("planetary tile compiler — compiled urban U1", () => {
  it("keeps explicit legacy mode byte-identical to the default c1 compiler", async () => {
    const fixture = buildFixture();
    const implicit = await compilerFor(fixture).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });
    const explicit = await new PlanetaryTileCompiler({
      reader: fixtureReader(structuredClone(fixture)),
      release: RELEASE,
      worldRevision: REVISION,
      compilerVersion: "c1",
      urbanMode: "legacy",
      scratchDir: "tmp/world-scratch-test"
    }).compileCluster({ targets: [TILE_A, TILE_B], kinds: ["buildings"] });
    expect(explicit.tiles.map((tile: CompiledTile) => tile.digest)).toEqual(
      implicit.tiles.map((tile: CompiledTile) => tile.digest)
    );
    expect(
      implicit.tiles.map((tile: CompiledTile) => ({
        kind: tile.kind,
        address: tile.address,
        digest: tile.digest
      }))
    ).toEqual([
      {
        kind: "buildings",
        address: { z: 13, x: 4085, y: 2725 },
        digest: "de72e641ad7fbca0ac034fad23547fa7d5659bf2eea15267824d41c6a91c31f0"
      },
      {
        kind: "buildings",
        address: { z: 13, x: 4086, y: 2725 },
        digest: "bb3172a10fc877d2cdb57e5237faa5300b3deb20f1464e67a465e1fb523e1ac1"
      }
    ]);
  });

  it("binds every compiler revision to one byte-producing urban schema", () => {
    expect(
      () =>
        new PlanetaryTileCompiler({
          reader: fixtureReader(buildFixture()),
          release: RELEASE,
          worldRevision: REVISION,
          compilerVersion: "c1",
          urbanMode: "compiled-basic",
          scratchDir: "tmp/world-scratch-test"
        })
    ).toThrow(/canonical urban mode legacy/);

    expect(
      () =>
        new PlanetaryTileCompiler({
          reader: fixtureReader(buildFixture()),
          release: RELEASE,
          worldRevision: "jl-overture-2026-07-22.0-c2",
          compilerVersion: "c2",
          urbanMode: "legacy",
          scratchDir: "tmp/world-scratch-test"
        })
    ).toThrow(/canonical urban mode compiled-basic/);

    expect(
      () =>
        new PlanetaryTileCompiler({
          reader: fixtureReader(buildFixture()),
          release: RELEASE,
          worldRevision: REVISION,
          compilerVersion: "c2",
          urbanMode: "compiled-basic",
          scratchDir: "tmp/world-scratch-test"
        })
    ).toThrow(/matching immutable world revision/);
  });

  it("makes omitted c2 mode canonical compiled-basic bytes", async () => {
    const explicit = await urbanCompilerFor(buildFixture()).compileCluster({
      targets: [TILE_A],
      kinds: ["buildings"]
    });
    const implicit = await new PlanetaryTileCompiler({
      reader: fixtureReader(buildFixture()),
      release: RELEASE,
      worldRevision: "jl-overture-2026-07-22.0-c2",
      compilerVersion: "c2",
      scratchDir: "tmp/world-scratch-test"
    }).compileCluster({ targets: [TILE_A], kinds: ["buildings"] });

    expect(implicit.tiles[0].digest).toBe(explicit.tiles[0].digest);
  });

  it("retains canonical names and provenance and emits deterministic descriptors", async () => {
    const fixture = buildFixture();
    Object.assign(fixture.buildings[0], {
      names: { primary: "Terminal House" },
      sources: [
        {
          dataset: "OpenStreetMap",
          record_id: "w123@4",
          license: "ODbL-1.0",
          property: "/properties/height",
          confidence: 0.95
        }
      ]
    });
    const first = await urbanCompilerFor(fixture).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });
    const second = await urbanCompilerFor(structuredClone(fixture)).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });
    expect(tileOf(first.tiles, "buildings", TILE_A.x).digest).toBe(
      tileOf(second.tiles, "buildings", TILE_A.x).digest
    );
    const envelope = decodeSemanticTile(
      tileOf(first.tiles, "buildings", TILE_A.x).bytes,
      "buildings"
    );
    expect(envelope).toMatchObject({
      urbanCompilerVersion: "u1",
      urbanMode: "compiled-basic"
    });
    const building = envelope.features.find((feature: { id: string }) => feature.id === "bld-a");
    expect(building).toMatchObject({
      name: "Terminal House",
      urban: {
        descriptorVersion: 1,
        sourceId: "bld-a",
        buildingClass: "residential",
        footprintClass: "multipart"
      }
    });
    expect(building.source[0]).toMatchObject({
      dataset: "OpenStreetMap",
      recordId: "w123@4",
      license: "ODbL-1.0",
      property: "/properties/height",
      confidence: 0.95
    });
  });

  it("canonically orders extended provenance records with identical source ids", async () => {
    const fixture = buildFixture();
    fixture.buildings[0].sources = [
      {
        dataset: "OpenStreetMap",
        record_id: "w123@4",
        update_time: "2026-07-21T00:00:00Z",
        license: "ODbL-1.0",
        property: "/properties/height",
        confidence: 0.95
      },
      {
        dataset: "OpenStreetMap",
        record_id: "w123@4",
        update_time: "2026-07-20T00:00:00Z",
        license: "ODbL-1.0",
        property: "/properties/num_floors",
        confidence: 0.7
      }
    ];
    const reversed = structuredClone(fixture);
    (reversed.buildings[0].sources as Record<string, unknown>[]).reverse();

    const forwardBuild = await urbanCompilerFor(fixture).compileCluster({
      targets: [TILE_A],
      kinds: ["buildings"]
    });
    const reverseBuild = await urbanCompilerFor(reversed).compileCluster({
      targets: [TILE_A],
      kinds: ["buildings"]
    });

    expect(forwardBuild.tiles[0].digest).toBe(reverseBuild.tiles[0].digest);
    const envelope = decodeSemanticTile(forwardBuild.tiles[0].bytes, "buildings");
    const source = envelope.features.find(
      (feature: { id: string }) => feature.id === "bld-a"
    ).source;
    expect(source.map((entry: { property: string }) => entry.property)).toEqual([
      "/properties/num_floors",
      "/properties/height"
    ]);
  });

  it("keeps c2 road bytes identical to the certified c1 compiler", async () => {
    const c1 = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["roads"]
    });
    const c2 = await urbanCompilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["roads"]
    });
    expect(c2.tiles.map((tile: CompiledTile) => tile.digest)).toEqual(
      c1.tiles.map((tile: CompiledTile) => tile.digest)
    );
    expect(c1.tiles.map((tile: CompiledTile) => tile.digest)).toEqual([
      "d27edc4101b71aa80038dd9d4f2d7bab3ffa7e7d761e7a3a25c706a4628b2e65",
      "7330c817e2d87df1daac3d8cc777360e914213d0201926bc6cbeb1e0b6579e3e"
    ]);
  });

  it("filters non-footprint c2 records before emitting a trusted adapter envelope", async () => {
    const fixture = buildFixture();
    fixture.buildings.push(
      {
        id: "bad-building-line",
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude),
        geometry_json: JSON.stringify({
          type: "LineString",
          coordinates: [
            [centreA.longitude, centreA.latitude],
            [centreA.longitude + 0.0001, centreA.latitude]
          ]
        })
      },
      {
        id: "bad-building-polygon",
        sources: [],
        bbox: bboxOf(centreA.longitude, centreA.latitude),
        geometry_json: JSON.stringify({
          type: "Polygon",
          coordinates: [[[centreA.longitude, centreA.latitude]]]
        })
      }
    );
    fixture.parts.push({
      id: "bad-part-line",
      building_id: "bld-a",
      sources: [],
      bbox: bboxOf(centreA.longitude, centreA.latitude),
      geometry_json: JSON.stringify({
        type: "LineString",
        coordinates: [
          [centreA.longitude, centreA.latitude],
          [centreA.longitude + 0.0001, centreA.latitude]
        ]
      })
    });

    const { tiles, report } = await urbanCompilerFor(fixture).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });
    const envelope = decodeSemanticTile(tileOf(tiles, "buildings", TILE_A.x).bytes, "buildings");
    expect(envelope.features.map((feature: { id: string }) => feature.id)).not.toContain(
      "bad-building-line"
    );
    expect(envelope.features.map((feature: { id: string }) => feature.id)).not.toContain(
      "bad-building-polygon"
    );
    expect(
      envelope.features.flatMap((feature: { parts?: { id: string }[] }) => feature.parts ?? [])
    ).not.toContainEqual(expect.objectContaining({ id: "bad-part-line" }));
    expect(report.malformedByReason).toMatchObject({
      "building:non-footprint-geometry": 2,
      "building_part:non-footprint-geometry": 1
    });
    expect(() =>
      adaptPlanetaryBuildingTile(envelope, { urbanMode: "compiled-basic" })
    ).not.toThrow();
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

  it("keeps c2 tile bytes independent of a cluster-expanded part query", async () => {
    const fixture = buildFixture();
    const boundsA = semanticTileBoundsFor(TILE_A);
    const farLongitude = boundsA.east + 0.025;
    const wideParent = fixture.buildings.find((building) => building.id === "bld-straddle")!;
    wideParent.bbox = {
      xmin: edgeLongitude - 0.0004,
      xmax: farLongitude + 0.0004,
      ymin: centreA.latitude - 0.0002,
      ymax: centreA.latitude + 0.0002
    };
    wideParent.geometry_json = JSON.stringify({
      type: "Polygon",
      coordinates: [
        [
          [edgeLongitude - 0.0004, centreA.latitude - 0.0002],
          [farLongitude + 0.0004, centreA.latitude - 0.0002],
          [farLongitude + 0.0004, centreA.latitude + 0.0002],
          [edgeLongitude - 0.0004, centreA.latitude + 0.0002],
          [edgeLongitude - 0.0004, centreA.latitude - 0.0002]
        ]
      ]
    });
    fixture.parts.push({
      id: "part-visible-only-in-b",
      building_id: "bld-straddle",
      height: 24,
      sources: [],
      bbox: bboxOf(farLongitude, centreA.latitude, 0.00015),
      geometry_json: JSON.stringify({
        type: "Polygon",
        coordinates: [
          [
            [farLongitude - 0.00015, centreA.latitude - 0.00015],
            [farLongitude + 0.00015, centreA.latitude - 0.00015],
            [farLongitude + 0.00015, centreA.latitude + 0.00015],
            [farLongitude - 0.00015, centreA.latitude + 0.00015],
            [farLongitude - 0.00015, centreA.latitude - 0.00015]
          ]
        ]
      })
    });

    const alone = await urbanCompilerFor(structuredClone(fixture)).compileCluster({
      targets: [TILE_A],
      kinds: ["buildings"]
    });
    const clustered = await urbanCompilerFor(structuredClone(fixture)).compileCluster({
      targets: [TILE_A, TILE_B],
      kinds: ["buildings"]
    });

    expect(tileOf(alone.tiles, "buildings", TILE_A.x).digest).toBe(
      tileOf(clustered.tiles, "buildings", TILE_A.x).digest
    );
    const a = decodeSemanticTile(tileOf(clustered.tiles, "buildings", TILE_A.x).bytes, "buildings");
    const b = decodeSemanticTile(tileOf(clustered.tiles, "buildings", TILE_B.x).bytes, "buildings");
    const parentA = a.features.find((feature: { id: string }) => feature.id === "bld-straddle");
    const parentB = b.features.find((feature: { id: string }) => feature.id === "bld-straddle");
    expect(parentA.parts).toEqual(parentB.parts);
    expect(parentB.parts.map((part: { id: string }) => part.id)).toContain(
      "part-visible-only-in-b"
    );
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
    const { tiles } = await compilerFor(buildFixture()).compileCluster({
      targets: [TILE_A, TILE_B]
    });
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
