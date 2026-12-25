import type { HydroCanvas2D } from "../../src/world/hydrology/HydroRasterPainter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoadGraphTile, RoadSegment } from "../../src/world/roads/RoadGraph";
import {
  BUCKETS_PER_SIDE,
  mercatorX,
  mercatorY,
  packRoadLeaf,
  querySegments
} from "../../src/world/roads/RoadLeafPack";
import {
  leafAffinityKey,
  leafCandidates,
  mercatorTileBounds
} from "../../src/world/roads/RoadLeafAddressing";
import { paintRoadTile, type RoadCanvas2D } from "../../src/world/roads/RoadRasterPainter";
import { RoadLeafSource } from "../../src/world/roads/RoadLeafSource";
import { WorldWorkerRuntime } from "../../src/world/worker/WorldWorkerRuntime";
import {
  RoadSurfaceImageryProvider,
  type RoadLeafState
} from "../../src/cesium/roads/RoadSurfaceImageryProvider";
import { InlineWorldWorker } from "../../src/world/worker/WorldWorkerPool";
import { DiscardEmptyTileImagePolicy } from "cesium";

const ORIGIN = { latitude: 40.758, longitude: -73.985 };

function segment(
  id: string,
  roadClass: RoadSegment["roadClass"],
  points: [number, number][],
  extra: Partial<RoadSegment> = {}
): RoadSegment {
  return {
    id,
    roadClass,
    geometry: points.map(([dLon, dLat]) => ({
      longitude: ORIGIN.longitude + dLon,
      latitude: ORIGIN.latitude + dLat
    })),
    sourceIds: [{ dataset: "Overture", recordId: id }],
    connectorRefs: [],
    widthConfidence: "inferred-class",
    ...extra
  };
}

function grid(count: number): RoadGraphTile {
  const segments: RoadSegment[] = [];
  for (let index = 0; index < count; index += 1) {
    const dLon = ((index % 40) - 20) * 0.0012;
    const dLat = (Math.floor(index / 40) - 20) * 0.0009;
    segments.push(
      segment(
        `s${index}`,
        index % 9 === 0 ? "primary" : index % 4 === 0 ? "footway" : "residential",
        [
          [dLon, dLat],
          [dLon + 0.0011, dLat + 0.0002],
          [dLon + 0.0013, dLat + 0.0008]
        ]
      )
    );
  }
  return { segments, connectors: [] };
}

/** Records strokes: style + every lineTo, so tests can inspect what was drawn. */
function recordingContext() {
  const strokes: {
    color: string;
    alpha: number;
    width: number;
    points: number;
    dashed: boolean;
  }[] = [];
  let points = 0;
  let dash: number[] = [];
  const context: RoadCanvas2D & HydroCanvas2D = {
    lineWidth: 1,
    strokeStyle: "#000",
    fillStyle: "#000",
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    closePath: () => undefined,
    fill: () => undefined,
    beginPath: () => {
      points = 0;
    },
    moveTo: () => {
      points += 1;
    },
    lineTo: () => {
      points += 1;
    },
    stroke: () => {
      strokes.push({
        color: String(context.strokeStyle),
        alpha: context.globalAlpha,
        width: context.lineWidth,
        points,
        dashed: dash.length > 0
      });
    },
    setLineDash: (segments) => {
      dash = segments;
    }
  };
  return { context, strokes };
}

function tileAt(z: number) {
  const n = 2 ** z;
  const x = Math.floor(((ORIGIN.longitude + 180) / 360) * n);
  const sin = Math.sin((ORIGIN.latitude * Math.PI) / 180);
  const y = Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n);
  return { z, x, y };
}

describe("road leaf packing", () => {
  it("bucket queries return exactly the segments a brute-force bounds test finds", () => {
    const leaf = packRoadLeaf([grid(1_600)]);
    expect(leaf.segmentCount).toBe(1_600);
    const stamp = new Uint32Array(leaf.segmentCount);
    const out: number[] = [];
    let mark = 1;
    for (let trial = 0; trial < 60; trial += 1) {
      const cx = leaf.minX + ((trial * 0.37) % 1) * (leaf.maxX - leaf.minX);
      const cy = leaf.minY + ((trial * 0.61) % 1) * (leaf.maxY - leaf.minY);
      const half = 40 + (trial % 7) * 120;
      const found = [
        ...querySegments(leaf, cx - half, cy - half, cx + half, cy + half, stamp, mark++, out)
      ].sort((a, b) => a - b);
      const expected: number[] = [];
      for (let index = 0; index < leaf.segmentCount; index += 1) {
        const b = leaf.bounds.subarray(index * 4, index * 4 + 4);
        if (b[2] >= cx - half && b[0] <= cx + half && b[3] >= cy - half && b[1] <= cy + half) {
          expected.push(index);
        }
      }
      expect(found).toEqual(expected);
    }
    expect(leaf.bucketStart.length).toBe(BUCKETS_PER_SIDE * BUCKETS_PER_SIDE + 1);
  });

  it("stores vertices in EPSG:3857 metres", () => {
    const leaf = packRoadLeaf([grid(1)]);
    expect(leaf.points[0]).toBeCloseTo(mercatorX(ORIGIN.longitude - 20 * 0.0012), 3);
    expect(leaf.points[1]).toBeCloseTo(mercatorY(ORIGIN.latitude - 20 * 0.0009), 3);
  });
});

describe("leaf addressing", () => {
  it("covers a raster tile with its ancestors and bounded descendants", () => {
    const candidates = leafCandidates({ z: 13, x: 100, y: 200 }, [11, 12, 13, 14]);
    expect(candidates).toContainEqual({ z: 11, x: 25, y: 50 });
    expect(candidates).toContainEqual({ z: 12, x: 50, y: 100 });
    expect(candidates).toContainEqual({ z: 13, x: 100, y: 200 });
    expect(candidates.filter((address) => address.z === 14)).toHaveLength(4);
    expect(leafAffinityKey({ z: 18, x: 100 * 32, y: 200 * 32 }, [11, 12, 13, 14])).toBe(
      `14/${100 * 2}/${200 * 2}`
    );
  });

  it("matches Web Mercator tile bounds", () => {
    const bounds = mercatorTileBounds({ z: 1, x: 1, y: 0 });
    expect(bounds.minX).toBeCloseTo(0, 6);
    expect(bounds.minY).toBeCloseTo(0, 6);
  });
});

describe("road raster painter", () => {
  const leaf = packRoadLeaf([grid(1_600)]);

  it("paints all casings before all fills, majors over minors, one stroke per style group", () => {
    const { context, strokes } = recordingContext();
    const tile = tileAt(16);
    const stats = paintRoadTile(context, mercatorTileBounds(tile), tile.z, 256, [leaf]);
    expect(stats.empty).toBe(false);
    expect(stats.strokes).toBe(strokes.length);
    expect(strokes.length).toBeLessThan(stats.segments);
    const firstFill = strokes.findIndex(
      (stroke) => stroke.alpha > 0.7 && stroke.color !== "#34353a" && stroke.color !== "#2c2d30"
    );
    const lastCasing = strokes.map((stroke) => stroke.color).lastIndexOf("#34353a");
    expect(lastCasing).toBeLessThan(firstFill);
  });

  it("draws true widths: a residential road doubles in pixels per zoom level", () => {
    const widthAt = (z: number) => {
      const { context, strokes } = recordingContext();
      const tile = tileAt(z);
      paintRoadTile(context, mercatorTileBounds(tile), tile.z, 256, [leaf]);
      return Math.max(
        ...strokes.filter((stroke) => stroke.color === "#67696c").map((stroke) => stroke.width)
      );
    };
    const at17 = widthAt(17);
    const at18 = widthAt(18);
    expect(at18 / at17).toBeGreaterThan(1.8);
    expect(at18 / at17).toBeLessThan(2.2);
  });

  it("hides paths at aircraft scale and sub-pixel roads fade instead of thickening", () => {
    const { context, strokes } = recordingContext();
    const tile = tileAt(13);
    paintRoadTile(context, mercatorTileBounds(tile), tile.z, 256, [leaf]);
    expect(strokes.some((stroke) => stroke.color === "#a29c90")).toBe(false);
    for (const stroke of strokes) expect(stroke.width).toBeGreaterThanOrEqual(0.5);
    expect(strokes.some((stroke) => stroke.alpha < 0.9)).toBe(true);
  });

  it("skips tunnels and adds markings only on wide roads at high zoom", () => {
    const tunnel = segment(
      "t",
      "primary",
      [
        [0, 0],
        [0.001, 0]
      ],
      { flagRules: [{ value: ["tunnel"] }] }
    );
    const avenue = segment(
      "a",
      "primary",
      [
        [0, 0.0005],
        [0.002, 0.0005]
      ],
      { widthRules: [{ value: 20 }] }
    );
    const packed = packRoadLeaf([{ segments: [tunnel, avenue], connectors: [] }]);
    const { context, strokes } = recordingContext();
    const tile = tileAt(19);
    const stats = paintRoadTile(context, mercatorTileBounds(tile), tile.z, 256, [packed]);
    expect(stats.segments).toBe(1);
    expect(strokes.some((stroke) => stroke.dashed)).toBe(true);
  });

  it("reports an empty tile where no road reaches", () => {
    const { context } = recordingContext();
    const stats = paintRoadTile(context, mercatorTileBounds({ z: 16, x: 0, y: 0 }), 16, 256, [
      leaf
    ]);
    expect(stats.empty).toBe(true);
  });
});

function jsonResponse(body: unknown, status = 200, type = "application/json"): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
}

const RELEASE = "2026-06-17.0";
const envelope = (z: number, x: number, y: number, features: RoadGraphTile[]) => ({
  schemaVersion: 1,
  tileFormatVersion: 1,
  kind: "roads",
  address: { z, x, y },
  overtureRelease: RELEASE,
  generatedAt: "2026-06-17T00:00:00Z",
  features
});

describe("road leaf source", () => {
  const leafTile = tileAt(13);

  function source(fetchImpl: typeof fetch, indexed?: { z: number; x: number; y: number }[]) {
    return new RoadLeafSource(
      {
        endpoint: { template: "https://world.test/roads/{z}/{x}/{y}.json", format: "json" },
        overtureRelease: RELEASE,
        availableLevels: [13],
        globalAddressable: false,
        indexedAddresses: indexed
      },
      fetchImpl
    );
  }

  it("fetches, validates and packs once, then answers from cache", async () => {
    let calls = 0;
    const roads = source(async () => {
      calls += 1;
      return jsonResponse(
        envelope(leafTile.z, leafTile.x, leafTile.y, [
          grid(50),
          { segments: [{} as RoadSegment], connectors: [] }
        ])
      );
    });
    const first = await roads.load(leafTile);
    const second = await roads.load(leafTile);
    expect(first?.packed.segmentCount).toBe(50);
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });

  it("remembers 404s and SPA HTML fallbacks as absent, and never fetches outside an index", async () => {
    let calls = 0;
    const html = source(async () => {
      calls += 1;
      return new Response("<html>", { status: 200, headers: { "content-type": "text/html" } });
    });
    expect(await html.load(leafTile)).toBeUndefined();
    expect(await html.load(leafTile)).toBeUndefined();
    expect(calls).toBe(1);
    const indexed = source(async () => {
      throw new Error("must not fetch");
    }, [{ z: 13, x: 1, y: 1 }]);
    expect(await indexed.load(leafTile)).toBeUndefined();
  });

  it("refuses a leaf from another release", async () => {
    const roads = source(async () =>
      jsonResponse({ ...envelope(13, 1, 1, []), overtureRelease: "latest" })
    );
    await expect(roads.load(leafTile)).rejects.toThrow(/release/);
  });
});

describe("road surface imagery provider", () => {
  const leafTile = tileAt(13);
  // Cesium's empty-tile sentinel is a DOM Image.
  beforeEach(() =>
    vi.stubGlobal(
      "Image",
      class {
        src = "";
      }
    )
  );
  afterEach(() => vi.unstubAllGlobals());

  function provider(state: (address: { z: number }) => RoadLeafState, maximumInFlight = 24) {
    const workers = new InlineWorldWorker(1, {
      fetchImpl: async () =>
        jsonResponse(envelope(leafTile.z, leafTile.x, leafTile.y, [grid(1_600)])),
      createCanvas: () => ({
        getContext: () => recordingContext().context,
        transferToImageBitmap: () => ({ fake: "bitmap" }) as unknown as ImageBitmap
      })
    });
    workers.broadcast({
      type: "roads:configure",
      config: {
        endpoint: { template: "https://world.test/roads/{z}/{x}/{y}.json", format: "json" },
        overtureRelease: RELEASE,
        availableLevels: [13],
        globalAddressable: false
      }
    });
    return new RoadSurfaceImageryProvider(workers, [13], { state }, "surface", maximumInFlight);
  }

  it("retries later while a leaf is unresolved, discards empty tiles, and paints the rest", async () => {
    const tile = tileAt(16);
    expect(provider(() => "pending").requestImage(tile.x, tile.y, tile.z)).toBeUndefined();
    const empty = await provider(() => "absent").requestImage(tile.x, tile.y, tile.z);
    expect(empty).toBe(DiscardEmptyTileImagePolicy.EMPTY_IMAGE);
    const painted = provider(() => "ready");
    const image = await painted.requestImage(tile.x, tile.y, tile.z);
    expect(image).toEqual({ fake: "bitmap" });
    expect(painted.stats.painted).toBe(1);
    expect(painted.stats.inFlight).toBe(0);
  });

  it("defers instead of queueing without bound", () => {
    const capped = provider(() => "ready", 1);
    const tile = tileAt(16);
    expect(capped.requestImage(tile.x, tile.y, tile.z)).toBeDefined();
    expect(capped.requestImage(tile.x + 1, tile.y, tile.z)).toBeUndefined();
    expect(capped.stats.deferredBusy).toBe(1);
  });
});

describe("world worker runtime", () => {
  it("paints without a canvas by reporting stats only", async () => {
    const tile = tileAt(13);
    const runtime = new WorldWorkerRuntime(
      () => undefined,
      async () => jsonResponse(envelope(tile.z, tile.x, tile.y, [grid(1_600)]))
    );
    await runtime.handle({
      type: "roads:configure",
      config: {
        endpoint: { template: "https://world.test/roads/{z}/{x}/{y}.json", format: "json" },
        overtureRelease: RELEASE,
        availableLevels: [13],
        globalAddressable: false
      }
    });
    const paintTile = tileAt(15);
    const result = await runtime.handle({
      type: "roads:paint",
      tile: paintTile,
      size: 256,
      style: "surface",
      leaves: [tile]
    });
    expect(result.empty).toBe(false);
    expect(result.bitmap).toBeUndefined();
    const telemetry = await runtime.handle({ type: "telemetry" });
    expect(telemetry.roads?.resident).toBe(1);
    expect(telemetry.rastersPainted).toBe(1);
  });
});
