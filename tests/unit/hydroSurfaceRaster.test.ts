import { DiscardEmptyTileImagePolicy } from "cesium";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HYDRO_RASTER_MAXIMUM_LEVEL,
  HydroSurfaceImageryProvider,
  hydroKindPlan,
  hydroMinimumLevel
} from "../../src/cesium/hydrology/HydroSurfaceLayer";
import type { HydroGraphTile, HydroReach } from "../../src/world/hydrology/HydroGraph";
import type { HydroLake, HydroLakeTile } from "../../src/world/hydrology/HydroLakeField";
import {
  lakeTierCode,
  packLakes,
  packRivers,
  riverTierCode
} from "../../src/world/hydrology/HydroLeafPack";
import { HydroLeafSource } from "../../src/world/hydrology/HydroLeafSource";
import {
  createHydroPaintScratch,
  HYDRO_TIER_MINIMUM_ZOOM,
  paintHydroTile,
  type HydroCanvas2D
} from "../../src/world/hydrology/HydroRasterPainter";
import { mercatorTileBounds } from "../../src/world/roads/RoadLeafAddressing";
import { mercatorX, mercatorY, queryBoundsIndex } from "../../src/world/roads/RoadLeafPack";
import type { RoadCanvas2D } from "../../src/world/roads/RoadRasterPainter";
import type {
  SemanticTileAddress,
  SemanticWorldManifest
} from "../../src/world/semantic/SemanticWorld";
import { InlineWorldWorker } from "../../src/world/worker/WorldWorkerPool";

const RELEASE = "hydro-test";
const ORIGIN = { latitude: 45.2, longitude: 7.6 };

function tileAt(z: number, latitude = ORIGIN.latitude, longitude = ORIGIN.longitude) {
  const count = 2 ** z;
  const sin = Math.sin((latitude * Math.PI) / 180);
  return {
    z,
    x: Math.floor(((longitude + 180) / 360) * count),
    y: Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * count)
  };
}

function reach(id: string, streamOrder: number, points: [number, number][]): HydroReach {
  return {
    id,
    fromNodeId: `${id}-a`,
    toNodeId: `${id}-b`,
    streamOrder,
    coordinates: points.map(([dLon, dLat]) => ({
      longitude: ORIGIN.longitude + dLon,
      latitude: ORIGIN.latitude + dLat
    }))
  };
}

function lake(
  id: string,
  areaSquareKilometers: number,
  size: number,
  extra: Partial<HydroLake> = {}
): HydroLake {
  const ring = [
    [-size, -size],
    [size, -size],
    [size, size],
    [-size, size],
    [-size, -size]
  ].map(([dLon, dLat]) => ({
    longitude: ORIGIN.longitude + dLon,
    latitude: ORIGIN.latitude + dLat
  }));
  return { id, sourceRecordId: id, areaSquareKilometers, polygons: [{ outer: ring }], ...extra };
}

function riverTile(address: SemanticTileAddress, reaches: HydroReach[]): HydroGraphTile {
  return { address, nodes: [], reaches, source: "fixture", generatedAt: "2026-01-01T00:00:00Z" };
}

function lakeTile(address: SemanticTileAddress, lakes: HydroLake[]): HydroLakeTile {
  return { address, lakes, source: "fixture", generatedAt: "2026-01-01T00:00:00Z" };
}

/** Major (order 7), medium (order 4) and local (order 2) reaches crossing the origin. */
function riverNetwork(): HydroReach[] {
  return [
    reach("major", 7, [
      [-0.4, -0.01],
      [0, 0],
      [0.4, 0.01]
    ]),
    reach("medium", 4, [
      [-0.01, -0.3],
      [0, 0],
      [0.01, 0.3]
    ]),
    reach("local", 2, [
      [-0.05, 0.05],
      [0, 0]
    ])
  ];
}

function recordingContext() {
  const operations: string[] = [];
  const context: RoadCanvas2D & HydroCanvas2D = {
    lineWidth: 1,
    strokeStyle: "#000",
    fillStyle: "#000",
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    closePath: () => undefined,
    setLineDash: () => undefined,
    stroke: () => {
      operations.push(
        `stroke ${String(context.strokeStyle)} ${context.lineWidth} ${context.globalAlpha}`
      );
    },
    fill: (rule?: string) => {
      operations.push(`fill ${String(context.fillStyle)} ${context.globalAlpha} ${rule}`);
    }
  };
  return { context, operations };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function envelope(
  kind: "hydroRivers" | "hydroLakes",
  address: SemanticTileAddress,
  features: unknown[]
) {
  return {
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind,
    address,
    overtureRelease: RELEASE,
    generatedAt: "2026-01-01T00:00:00Z",
    features
  };
}

describe("hydrology leaf packing", () => {
  it("bucket queries return exactly the reaches a brute-force bounds test finds", () => {
    const reaches: HydroReach[] = [];
    for (let index = 0; index < 400; index += 1) {
      const dLon = ((index % 20) - 10) * 0.05;
      const dLat = (Math.floor(index / 20) - 10) * 0.04;
      reaches.push(
        reach(`r${index}`, 1 + (index % 7), [
          [dLon, dLat],
          [dLon + 0.03, dLat + 0.01],
          [dLon + 0.05, dLat + 0.04]
        ])
      );
    }
    const packed = packRivers([riverTile(tileAt(8), reaches)]);
    const stamp = new Uint32Array(packed.index.count);
    const query = {
      minX: mercatorX(ORIGIN.longitude - 0.1),
      minY: mercatorY(ORIGIN.latitude - 0.1),
      maxX: mercatorX(ORIGIN.longitude + 0.12),
      maxY: mercatorY(ORIGIN.latitude + 0.08)
    };
    const found = [
      ...queryBoundsIndex(
        packed.index,
        query.minX,
        query.minY,
        query.maxX,
        query.maxY,
        stamp,
        1,
        []
      )
    ].sort((a, b) => a - b);
    const expected: number[] = [];
    for (let item = 0; item < packed.index.count; item += 1) {
      const [minX, minY, maxX, maxY] = packed.index.bounds.subarray(item * 4, item * 4 + 4);
      if (maxX >= query.minX && minX <= query.maxX && maxY >= query.minY && minY <= query.maxY) {
        expected.push(item);
      }
    }
    expect(found).toEqual(expected);
    expect(found.length).toBeGreaterThan(0);
  });

  it("keeps the old renderer's tiers and drops degenerate geometry", () => {
    expect(riverTierCode(reach("a", 6, []))).toBe(0);
    expect(riverTierCode({ ...reach("b", 1, []), dischargeCubicMetersPerSecond: 1_500 })).toBe(0);
    expect(riverTierCode(reach("c", 4, []))).toBe(1);
    expect(riverTierCode({ ...reach("d", 1, []), dischargeCubicMetersPerSecond: 90 })).toBe(1);
    expect(riverTierCode(reach("e", 3, []))).toBe(2);
    expect(lakeTierCode(lake("l1", 300, 0.1))).toBe(0);
    expect(lakeTierCode(lake("l2", 6, 0.1))).toBe(1);
    expect(lakeTierCode(lake("l3", 1, 0.1))).toBe(2);

    const rivers = packRivers([
      riverTile(tileAt(8), [...riverNetwork(), reach("dot", 2, [[0, 0]])])
    ]);
    expect(rivers.index.count).toBe(3);
    const holed: HydroLake = {
      ...lake("ring", 40, 0.2),
      polygons: [
        { ...lake("ring", 40, 0.2).polygons[0], holes: [lake("hole", 1, 0.05).polygons[0].outer] },
        { outer: lake("sliver", 1, 0.1).polygons[0].outer.slice(0, 3) }
      ]
    };
    const lakes = packLakes([lakeTile(tileAt(8), [holed])]);
    expect(lakes.index.count).toBe(1);
    expect(lakes.ringStart[1] - lakes.ringStart[0]).toBe(2);
  });
});

describe("hydrology raster painter", () => {
  const leaf = tileAt(8);
  const rivers = [packRivers([riverTile(leaf, riverNetwork())])];
  const lakes = [
    packLakes([
      lakeTile(leaf, [
        lake("big", 400, 0.02),
        lake("reservoir", 8, 0.01, { reservoir: true }),
        lake("pond", 1, 0.005)
      ])
    ])
  ];

  function paintAt(z: number, layers = { rivers: true, lakes: true }) {
    const { context, operations } = recordingContext();
    const tile = tileAt(z);
    const stats = paintHydroTile(
      context,
      mercatorTileBounds(tile),
      z,
      256,
      rivers,
      lakes,
      layers,
      createHydroPaintScratch()
    );
    return { stats, operations };
  }

  it("draws lakes first, then rivers local to major, one stroke per tier, in the old colours", () => {
    const { stats, operations } = paintAt(12);
    expect(operations).toEqual([
      "fill #347d99 0.78 evenodd",
      "fill #39778c 0.78 evenodd",
      "fill #347d99 0.78 evenodd",
      "stroke #356877 1.35 0.68",
      "stroke #39758e 2.2 0.84",
      "stroke #397fa2 3.2 0.84"
    ]);
    expect(stats).toEqual({ empty: false, rivers: 3, lakes: 3 });
  });

  it("shows only the tiers the old screen-space bands showed at each zoom", () => {
    expect(HYDRO_TIER_MINIMUM_ZOOM).toEqual([0, 9, 11]);
    expect(paintAt(8).stats).toEqual({ empty: false, rivers: 1, lakes: 1 });
    expect(paintAt(10).stats).toEqual({ empty: false, rivers: 2, lakes: 2 });
    expect(paintAt(11).stats).toEqual({ empty: false, rivers: 3, lakes: 3 });
  });

  it("honours the river and lake switches and reports empty tiles", () => {
    expect(paintAt(12, { rivers: false, lakes: true }).stats).toEqual({
      empty: false,
      rivers: 0,
      lakes: 3
    });
    expect(paintAt(12, { rivers: true, lakes: false }).stats).toEqual({
      empty: false,
      rivers: 3,
      lakes: 0
    });
    const far = tileAt(12, -30, 140);
    const { context, operations } = recordingContext();
    const stats = paintHydroTile(context, mercatorTileBounds(far), 12, 256, rivers, lakes, {
      rivers: true,
      lakes: true
    });
    expect(stats.empty).toBe(true);
    expect(operations).toEqual([]);
  });
});

describe("hydrology leaf source", () => {
  const leaf = tileAt(8);

  it("fetches, packs and caches each kind; 404s and HTML fallbacks are absent; the index is authoritative", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/missing/")) return jsonResponse({}, 404);
      if (url.includes("/spa/"))
        return new Response("<html>", { headers: { "content-type": "text/html" } });
      if (url.includes("hydroRivers"))
        return jsonResponse(envelope("hydroRivers", leaf, [riverTile(leaf, riverNetwork())]));
      return jsonResponse(envelope("hydroLakes", leaf, [lakeTile(leaf, [lake("l", 10, 0.01)])]));
    });
    const source = new HydroLeafSource(
      {
        overtureRelease: RELEASE,
        rivers: {
          endpoint: { template: "https://world.test/hydroRivers/{z}/{x}/{y}.json", format: "json" }
        },
        lakes: {
          endpoint: { template: "https://world.test/hydroLakes/{z}/{x}/{y}.json", format: "json" },
          indexedAddresses: [leaf]
        }
      },
      fetchImpl as unknown as typeof fetch
    );
    const [rivers] = await source.rivers([leaf]);
    expect(rivers.index.count).toBe(3);
    expect((await source.lakes([leaf, { ...leaf, x: leaf.x + 1 }])).length).toBe(1);
    await source.rivers([leaf]);
    await source.lakes([leaf]);
    // One fetch per kind; the unindexed lake leaf was never requested.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(source.telemetry).toMatchObject({ resident: 2, fetched: 2, absent: 0 });

    const sparse = new HydroLeafSource(
      {
        overtureRelease: RELEASE,
        rivers: {
          endpoint: { template: "https://world.test/missing/{z}/{x}/{y}.json", format: "json" }
        },
        lakes: { endpoint: { template: "https://world.test/spa/{z}/{x}/{y}.json", format: "json" } }
      },
      fetchImpl as unknown as typeof fetch
    );
    expect(await sparse.rivers([leaf])).toEqual([]);
    expect(await sparse.lakes([leaf])).toEqual([]);
    await sparse.rivers([leaf]);
    expect(sparse.telemetry.absent).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("refuses a leaf from another release", async () => {
    const source = new HydroLeafSource(
      {
        overtureRelease: "other-release",
        rivers: {
          endpoint: { template: "https://world.test/hydroRivers/{z}/{x}/{y}.json", format: "json" }
        }
      },
      (async () =>
        jsonResponse(
          envelope("hydroRivers", leaf, [riverTile(leaf, riverNetwork())])
        )) as unknown as typeof fetch
    );
    await expect(source.rivers([leaf])).rejects.toThrow(/release/);
  });
});

describe("hydrology imagery provider", () => {
  const leaf = tileAt(8);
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

  function manifest(tileIndex?: SemanticWorldManifest["tileIndex"]): SemanticWorldManifest {
    return {
      schemaVersion: 1,
      tileFormatVersion: 1,
      overtureRelease: RELEASE,
      overtureSchemaVersion: "external-hydrology-v1",
      generatedAt: "2026-01-01T00:00:00Z",
      tileAddressing: "web-mercator-zxy",
      availableLevels: [8],
      themes: ["water"],
      roads: { template: "roads/{z}/{x}/{y}.json", format: "json" },
      buildings: { template: "buildings/{z}/{x}/{y}.json", format: "json" },
      hydroRivers: { template: "https://world.test/hydroRivers/{z}/{x}/{y}.json", format: "json" },
      hydroLakes: { template: "https://world.test/hydroLakes/{z}/{x}/{y}.json", format: "json" },
      tileIndex,
      attribution: []
    };
  }

  it("plans from the exact index: its levels, its members, coarsest level two above the leaves", () => {
    const indexed = manifest({ hydroRivers: [leaf], hydroLakes: [] });
    const rivers = hydroKindPlan(indexed, "hydroRivers");
    expect(rivers?.levels).toEqual([8]);
    expect(rivers?.availability.state(leaf)).toBe("ready");
    expect(rivers?.availability.state({ ...leaf, x: leaf.x + 1 })).toBe("absent");
    expect(hydroKindPlan(indexed, "hydroLakes")).toBeUndefined();
    expect(hydroKindPlan(manifest(), "hydroLakes")?.availability.state(leaf)).toBe("ready");
    expect(hydroMinimumLevel([rivers, undefined])).toBe(6);
    expect(hydroMinimumLevel([{ ...rivers!, levels: [20] }])).toBe(HYDRO_RASTER_MAXIMUM_LEVEL);
  });

  it("paints through the workers, asks only for switched-on kinds, and discards tiles with no leaves", async () => {
    const requested: string[] = [];
    const workers = new InlineWorldWorker(1, {
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url.includes("hydroRivers") ? "rivers" : "lakes");
        return url.includes("hydroRivers")
          ? jsonResponse(envelope("hydroRivers", leaf, [riverTile(leaf, riverNetwork())]))
          : jsonResponse(envelope("hydroLakes", leaf, [lakeTile(leaf, [lake("l", 10, 0.01)])]));
      }) as unknown as typeof fetch,
      createCanvas: () => ({
        getContext: () => recordingContext().context,
        transferToImageBitmap: () => ({ fake: "bitmap" }) as unknown as ImageBitmap
      })
    });
    const world = manifest({ hydroRivers: [leaf], hydroLakes: [leaf] });
    const rivers = hydroKindPlan(world, "hydroRivers");
    const lakes = hydroKindPlan(world, "hydroLakes");
    workers.broadcast({
      type: "hydro:configure",
      config: { overtureRelease: RELEASE, rivers: rivers?.config, lakes: lakes?.config }
    });
    const provider = new HydroSurfaceImageryProvider(workers, rivers, lakes, {
      rivers: true,
      lakes: false
    });
    expect(provider.minimumLevel).toBe(6);
    expect(provider.maximumLevel).toBe(HYDRO_RASTER_MAXIMUM_LEVEL);
    const tile = tileAt(12);
    expect(await provider.requestImage(tile.x, tile.y, tile.z)).toEqual({ fake: "bitmap" });
    expect(requested).toEqual(["rivers"]);
    const elsewhere = tileAt(12, -30, 140);
    expect(await provider.requestImage(elsewhere.x, elsewhere.y, elsewhere.z)).toBe(
      DiscardEmptyTileImagePolicy.EMPTY_IMAGE
    );
    expect(provider.stats).toMatchObject({ requested: 2, painted: 1, empty: 1, inFlight: 0 });
  });
});
