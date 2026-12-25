import { describe, expect, it, vi } from "vitest";
import {
  BoundingSphere,
  Cartesian3,
  Cartographic,
  GeographicTilingScheme,
  HeightmapTerrainData,
  QuantizedMeshTerrainData,
  type TerrainData,
  type TerrainProvider
} from "cesium";
import {
  ElevationStore,
  geographicTileFor,
  geographicTileRectangle,
  geographicTilesCovering,
  rasterizeQuantizedMesh,
  sampleElevationGrid,
  type ElevationGrid
} from "../../src/world/elevation/ElevationGrid";
import {
  TerrainElevationService,
  quantizedMeshPayload
} from "../../src/cesium/elevation/TerrainElevationService";
import { InlineWorldWorker } from "../../src/world/worker/WorldWorkerPool";
import {
  AircraftGroundProbe,
  aircraftGroundLevel
} from "../../src/cesium/elevation/AircraftGroundProbe";

const scheme = new GeographicTilingScheme();
const toDegrees = (radians: number) => (radians * 180) / Math.PI;

/** A regular-grid quantized mesh whose heights follow `height(u, v)` (u, v in 0..1). */
function quantizedMesh(
  side: number,
  height: (u: number, v: number) => number,
  diagonalFlip = false
): QuantizedMeshTerrainData {
  const count = side * side;
  const u = new Uint16Array(count);
  const v = new Uint16Array(count);
  const h = new Uint16Array(count);
  let minimumHeight = Infinity;
  let maximumHeight = -Infinity;
  const raw: number[] = [];
  for (let row = 0; row < side; row += 1) {
    for (let column = 0; column < side; column += 1) {
      const value = height(column / (side - 1), row / (side - 1));
      raw.push(value);
      minimumHeight = Math.min(minimumHeight, value);
      maximumHeight = Math.max(maximumHeight, value);
    }
  }
  for (let row = 0; row < side; row += 1) {
    for (let column = 0; column < side; column += 1) {
      const index = row * side + column;
      u[index] = Math.round((column / (side - 1)) * 32767);
      v[index] = Math.round((row / (side - 1)) * 32767);
      h[index] = Math.round(
        ((raw[index] - minimumHeight) / Math.max(1e-9, maximumHeight - minimumHeight)) * 32767
      );
    }
  }
  const indices: number[] = [];
  for (let row = 0; row < side - 1; row += 1) {
    for (let column = 0; column < side - 1; column += 1) {
      const a = row * side + column;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      if (diagonalFlip) indices.push(a, b, c, b, d, c);
      else indices.push(a, b, d, a, d, c);
    }
  }
  const quantizedVertices = new Uint16Array(count * 3);
  quantizedVertices.set(u, 0);
  quantizedVertices.set(v, count);
  quantizedVertices.set(h, count * 2);
  const edge = (filter: (row: number, column: number) => boolean) => {
    const values: number[] = [];
    for (let row = 0; row < side; row += 1) {
      for (let column = 0; column < side; column += 1)
        if (filter(row, column)) values.push(row * side + column);
    }
    return values;
  };
  return new QuantizedMeshTerrainData({
    quantizedVertices,
    indices: new Uint16Array(indices),
    minimumHeight,
    maximumHeight,
    boundingSphere: new BoundingSphere(Cartesian3.ZERO, 1),
    horizonOcclusionPoint: new Cartesian3(1, 1, 1),
    westIndices: edge((_, column) => column === 0),
    southIndices: edge((row) => row === 0),
    eastIndices: edge((_, column) => column === side - 1),
    northIndices: edge((row) => row === side - 1),
    westSkirtHeight: 1,
    southSkirtHeight: 1,
    eastSkirtHeight: 1,
    northSkirtHeight: 1,
    childTileMask: 15
  });
}

const relief = (u: number, v: number) =>
  20 + 35 * u + 18 * v + 12 * Math.sin(u * 7) * Math.cos(v * 5);

describe("geographic tile math", () => {
  it("matches Cesium's GeographicTilingScheme for tile lookup and rectangles", () => {
    for (let index = 0; index < 400; index += 1) {
      const longitude = -179.9 + ((index * 37.31) % 359.8);
      const latitude = -89.9 + ((index * 17.77) % 179.8);
      for (const level of [0, 6, 13, 15]) {
        const ours = geographicTileFor(longitude, latitude, level);
        const theirs = scheme.positionToTileXY(
          Cartographic.fromDegrees(longitude, latitude),
          level
        )!;
        expect([ours.x, ours.y]).toEqual([theirs.x, theirs.y]);
        const rectangle = geographicTileRectangle(ours);
        const cesium = scheme.tileXYToRectangle(ours.x, ours.y, level);
        expect(rectangle.west).toBeCloseTo(toDegrees(cesium.west), 9);
        expect(rectangle.north).toBeCloseTo(toDegrees(cesium.north), 9);
      }
    }
  });

  it("covers a rectangle with exactly the intersecting tiles", () => {
    const tiles = geographicTilesCovering(
      { west: -74.02, south: 40.7, east: -73.93, north: 40.8 },
      15
    );
    for (const tile of tiles) {
      const rectangle = geographicTileRectangle(tile);
      expect(rectangle.east).toBeGreaterThan(-74.02);
      expect(rectangle.west).toBeLessThan(-73.93);
    }
    expect(new Set(tiles.map((tile) => `${tile.x}/${tile.y}`)).size).toBe(tiles.length);
  });
});

describe("quantized-mesh rasterisation", () => {
  it("reproduces Cesium's own interpolateHeight at every post of a matching grid", () => {
    const data = quantizedMesh(17, relief);
    const tile = geographicTileFor(-73.985, 40.758, 15);
    const rectangle = scheme.tileXYToRectangle(tile.x, tile.y, tile.level);
    const heights = rasterizeQuantizedMesh(quantizedMeshPayload(data)!, 17);
    for (let row = 0; row < 17; row += 1) {
      for (let column = 0; column < 17; column += 1) {
        const longitude = rectangle.west + (rectangle.width * column) / 16;
        const latitude = rectangle.south + (rectangle.height * row) / 16;
        const expected = data.interpolateHeight(rectangle, longitude, latitude)!;
        expect(heights[row * 17 + column]).toBeCloseTo(expected, 2);
      }
    }
  });

  it("samples within the mesh's own linear error between posts", () => {
    const data = quantizedMesh(33, relief, true);
    const tile = geographicTileFor(-73.985, 40.758, 15);
    const rectangle = scheme.tileXYToRectangle(tile.x, tile.y, tile.level);
    const heights = rasterizeQuantizedMesh(quantizedMeshPayload(data)!, 65);
    const grid: ElevationGrid = {
      tile,
      rectangle: geographicTileRectangle(tile),
      posts: 65,
      heights,
      minimumHeight: 0,
      maximumHeight: 0
    };
    let worst = 0;
    for (let index = 0; index < 500; index += 1) {
      const fu = ((index * 0.6180339) % 1) * 0.999;
      const fv = ((index * 0.4142135) % 1) * 0.999;
      const longitude = rectangle.west + rectangle.width * fu;
      const latitude = rectangle.south + rectangle.height * fv;
      const expected = data.interpolateHeight(rectangle, longitude, latitude)!;
      const actual = sampleElevationGrid(grid, toDegrees(longitude), toDegrees(latitude));
      worst = Math.max(worst, Math.abs(actual - expected));
    }
    // A 65-post grid over a 33-vertex TIN: sub-decimetre on tens of metres of relief.
    expect(worst).toBeLessThan(0.1);
  });

  it("fills posts no triangle covers instead of leaving zeros", () => {
    const data = quantizedMesh(3, () => 50);
    const payload = quantizedMeshPayload(data)!;
    // Drop half the triangles: their posts must still get a real height.
    payload.indices = payload.indices.slice(0, payload.indices.length / 2);
    const heights = rasterizeQuantizedMesh(payload, 9);
    expect(Math.min(...heights)).toBeCloseTo(50, 3);
  });
});

describe("elevation store", () => {
  it("answers from the finest resident grid", () => {
    const store = new ElevationStore();
    const coarse = geographicTileFor(-73.985, 40.758, 12);
    const fine = geographicTileFor(-73.985, 40.758, 15);
    const flat = (tile: typeof coarse, value: number): ElevationGrid => ({
      tile,
      rectangle: geographicTileRectangle(tile),
      posts: 2,
      heights: new Float32Array(4).fill(value),
      minimumHeight: value,
      maximumHeight: value
    });
    store.put(flat(coarse, 10));
    expect(store.sample(-73.985, 40.758)).toBe(10);
    store.put(flat(fine, 30));
    expect(store.sample(-73.985, 40.758)).toBe(30);
    expect(store.levelAt(-73.985, 40.758)).toBe(15);
    store.drop(fine);
    expect(store.sample(-73.985, 40.758)).toBe(10);
    expect(store.sample(120, -30)).toBeUndefined();
  });
});

interface FakeProviderOptions {
  /** Levels at or below which data exists. */
  deepestLevel: number;
  kind?: "quantized" | "heightmap";
}

function fakeProvider(options: FakeProviderOptions) {
  const requests: string[] = [];
  const provider = {
    tilingScheme: scheme,
    getTileDataAvailable: (_x: number, _y: number, level: number) => level <= options.deepestLevel,
    requestTileGeometry: (x: number, y: number, level: number): Promise<TerrainData> => {
      requests.push(`${level}/${x}/${y}`);
      if (level > options.deepestLevel) return Promise.reject(new Error("404"));
      if (options.kind === "heightmap") {
        const buffer = new Float32Array(16 * 16);
        for (let index = 0; index < buffer.length; index += 1) buffer[index] = 100 + (index % 16);
        return Promise.resolve(new HeightmapTerrainData({ buffer, width: 16, height: 16 }));
      }
      return Promise.resolve(quantizedMesh(17, relief));
    }
  } as unknown as TerrainProvider;
  return { provider, requests };
}

async function settle(service: TerrainElevationService, promise: Promise<void>): Promise<void> {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  for (let frame = 0; frame < 200 && !done; frame += 1) {
    service.update(50);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(done).toBe(true);
}

const MIDTOWN = { west: -73.99, south: 40.755, east: -73.98, north: 40.76 };

describe("terrain elevation service", () => {
  it("rasterises provider tiles in a worker and samples them on the main thread", async () => {
    const transport = new InlineWorldWorker(2);
    const { provider } = fakeProvider({ deepestLevel: 16 });
    const service = new TerrainElevationService(provider, transport);
    expect(service.isReady(MIDTOWN, 15)).toBe(false);
    await settle(service, service.ensure(MIDTOWN, 15));
    expect(service.isReady(MIDTOWN, 15)).toBe(true);
    const height = service.sample(-73.985, 40.758)!;
    expect(height).toBeGreaterThan(19);
    expect(height).toBeLessThan(90);
    service.update();
    // Every worker received the grids, so worker-side placement sees the same ground.
    for (const runtime of transport.runtimes) {
      expect(runtime.elevation.sample(-73.985, 40.758)).toBeCloseTo(height, 5);
    }
  });

  it("falls back to the deepest ancestor that has data", async () => {
    const { provider, requests } = fakeProvider({ deepestLevel: 12 });
    const service = new TerrainElevationService(provider, new InlineWorldWorker());
    await settle(service, service.ensure(MIDTOWN, 15));
    expect(service.store.levelAt(-73.985, 40.758)).toBe(12);
    // Unavailable levels are skipped by availability, never fetched.
    expect(requests.every((key) => Number(key.split("/")[0]) <= 12)).toBe(true);
    expect(service.telemetry.fallbacks).toBeGreaterThan(0);
    // State counts are kept incrementally: every ready record owns one resident grid.
    expect(service.telemetry.ready).toBe(service.store.size);
  });

  it("samples heightmap terrain in bounded main-thread slices", async () => {
    const { provider } = fakeProvider({ deepestLevel: 16, kind: "heightmap" });
    const service = new TerrainElevationService(provider, new InlineWorldWorker());
    await settle(service, service.ensure(MIDTOWN, 15));
    const height = service.sample(-73.985, 40.758)!;
    expect(height).toBeGreaterThanOrEqual(100);
    expect(height).toBeLessThanOrEqual(115);
  });

  it("evicts least recently used grids beyond its budget", async () => {
    let clock = 0;
    const { provider } = fakeProvider({ deepestLevel: 16 });
    const service = new TerrainElevationService(provider, new InlineWorldWorker(), {
      maximumGrids: 4,
      minimumResidencyMs: 0,
      now: () => clock
    });
    await settle(service, service.ensure(MIDTOWN, 15));
    const first = service.store.size;
    clock += 1_000;
    await settle(service, service.ensure({ west: 10, south: 10, east: 10.02, north: 10.02 }, 15));
    service.update();
    expect(service.store.size).toBeLessThanOrEqual(4);
    expect(service.telemetry.gridsEvicted).toBeGreaterThan(0);
    expect(service.telemetry.ready).toBe(service.store.size);
    expect(first).toBeGreaterThan(0);
  });
});

describe("aircraft ground probe", () => {
  const position = Cartographic.fromDegrees(-73.985, 40.758);

  it("prefetch requests tiles without waiting, and the probe then answers from the grids", async () => {
    const { provider, requests } = fakeProvider({ deepestLevel: 16 });
    const service = new TerrainElevationService(provider, new InlineWorldWorker());
    const fallback = vi.fn(() => 5);
    const probe = new AircraftGroundProbe(service, fallback, () => 300);
    // Nothing resident yet: Cesium's answer stands in.
    expect(probe.getHeight(position)).toBe(5);
    const tile = geographicTileFor(-73.985, 40.758, 16);
    expect(service.isReady(geographicTileRectangle(tile), 16)).toBe(false);
    await settle(service, service.ensure(geographicTileRectangle(tile), 16));
    expect(requests.some((request) => request.startsWith("16/"))).toBe(true);
    const height = probe.getHeight(position)!;
    expect(height).toBeCloseTo(service.sample(-73.985, 40.758)!, 6);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("asks for a few tiles at a level that follows clearance, only when the tile changes", () => {
    expect(aircraftGroundLevel(50)).toBe(16);
    expect(aircraftGroundLevel(5_000)).toBe(14);
    expect(aircraftGroundLevel(11_000)).toBe(12);
    const prefetched: { level: number }[][] = [];
    let viewpoint = 100;
    const probe = new AircraftGroundProbe(
      { sample: () => 10, prefetch: (tiles) => prefetched.push([...tiles]) },
      () => undefined,
      () => viewpoint
    );
    probe.getHeight(position);
    probe.getHeight(position);
    expect(prefetched).toHaveLength(1);
    expect(prefetched[0].length).toBeGreaterThanOrEqual(1);
    expect(prefetched[0].length).toBeLessThanOrEqual(4);
    expect(prefetched[0].every((tile) => tile.level === 16)).toBe(true);
    viewpoint = 11_000;
    probe.getHeight(position);
    expect(prefetched).toHaveLength(2);
    expect(prefetched[1].every((tile) => tile.level === 12)).toBe(true);
    // Parked: the same tiles are touched again now and then so they stay resident.
    for (let call = 0; call < 240; call += 1) probe.getHeight(position);
    expect(prefetched.length).toBeGreaterThanOrEqual(4);
  });
});
