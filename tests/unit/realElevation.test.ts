import { afterEach, describe, it, expect, vi } from "vitest";
import { RealElevationProvider } from "../../src/world/RealElevationProvider";
import type {
  EarthTileProvider,
  TerrainTileData,
  TileKey
} from "../../src/world/EarthTileProvider";
import { terrainGridResolution } from "../../src/world/EarthTileProvider";
import {
  mercatorMetersPerPixel,
  mercatorTileSample
} from "../../src/world/GeoCoordinates";
import { proceduralDetail, slopeFactor } from "../../src/world/TerrainDetail";

const TILE = 256;
const EVEREST = { lat: 27.9881, lon: 86.925 };

/** Sentinel height, so "the fallback ran" is unmistakable in an assertion. */
const FALLBACK_HEIGHT = -9999;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

class SentinelFallback implements EarthTileProvider {
  readonly name = "SentinelFallback";
  tileRequests = 0;

  getHeightAt(): number {
    return FALLBACK_HEIGHT;
  }

  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    this.tileRequests += 1;
    return {
      key,
      bounds: { minLat: 0, maxLat: 1, minLon: 0, maxLon: 1 },
      width: 2,
      height: 2,
      elevations: new Float32Array([
        FALLBACK_HEIGHT,
        FALLBACK_HEIGHT,
        FALLBACK_HEIGHT,
        FALLBACK_HEIGHT
      ])
    };
  }
}

function makeProvider(options: Record<string, unknown> = {}) {
  const fallback = new SentinelFallback();
  const provider = new RealElevationProvider({
    fallbackProvider: fallback,
    // Every tile these tests use is injected with seedTile(), so both the
    // persistent store and the network are off. Without this the suite would
    // quietly download real DEM from AWS and its assertions would depend on
    // whether the machine running it has internet.
    tileCache: null,
    network: false,
    ...options
  });
  return { provider, fallback };
}

function constantTile(value: number): Int16Array {
  return new Int16Array(TILE * TILE).fill(value);
}

/** Seed the single tile covering a point at one zoom level. */
function seedAt(
  provider: RealElevationProvider,
  lat: number,
  lon: number,
  zoom: number,
  grid: Int16Array
) {
  provider.seedTile(mercatorTileSample(lat, lon, zoom).id, grid);
}

/**
 * Seed a 3x3 block of tiles whose heights ramp continuously eastward across the
 * whole block, so samples near a tile seam still have real neighbours.
 */
function seedRampBlock(
  provider: RealElevationProvider,
  lat: number,
  lon: number,
  zoom: number
) {
  const [, txs, tys] = mercatorTileSample(lat, lon, zoom).id.split("/");
  const tx0 = Number(txs);
  const ty0 = Number(tys);

  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      const grid = new Int16Array(TILE * TILE);
      for (let y = 0; y < TILE; y += 1) {
        for (let x = 0; x < TILE; x += 1) {
          // +1 m per pixel east, continuous across the tile seams.
          grid[y * TILE + x] = (dx + 1) * TILE + x;
        }
      }
      provider.seedTile(`${zoom}/${tx0 + dx}/${ty0 + dy}`, grid);
    }
  }
}

describe("RealElevationProvider — hierarchical DEM sampling", () => {
  it("raises vertex density at the low-altitude globe LODs", () => {
    expect(terrainGridResolution(9)).toBe(65);
    expect(terrainGridResolution(12)).toBe(97);
    expect(terrainGridResolution(13)).toBe(129);
    expect(terrainGridResolution(14)).toBe(129);
  });

  it("uses the enlarged default streamed-tile working set", () => {
    const { provider } = makeProvider();
    expect((provider as unknown as { cacheLimit: number }).cacheLimit).toBe(1024);
  });

  it("falls back to procedural only when no real level covers the point", () => {
    const { provider } = makeProvider();
    expect(provider.getHeightAt(EVEREST.lat, EVEREST.lon)).toBe(FALLBACK_HEIGHT);
    expect(provider.hasRealData).toBe(false);
  });

  it("samples a coarse real level when fine tiles are un-cached", () => {
    const { provider } = makeProvider();
    // Only the zoom 4 base pyramid is warm — exactly the state during the first
    // seconds of flight, or anywhere high-res tiles have not streamed yet.
    seedAt(provider, EVEREST.lat, EVEREST.lon, 4, constantTile(5200));

    const height = provider.getHeightAt(EVEREST.lat, EVEREST.lon);
    expect(height).not.toBe(FALLBACK_HEIGHT);
    // A constant tile has zero slope, so no procedural detail is added and the
    // real value comes through untouched.
    expect(height).toBeCloseTo(5200, 6);
    expect(provider.hasRealData).toBe(true);
  });

  it("treats exactly zero metres as resident DEM rather than a cache miss", () => {
    const { provider } = makeProvider();
    seedAt(provider, EVEREST.lat, EVEREST.lon, 4, constantTile(0));
    expect(provider.getHeightAt(EVEREST.lat, EVEREST.lon)).toBe(0);
  });

  it("prefers the finest resident level over coarser ones", () => {
    const { provider } = makeProvider();
    seedAt(provider, EVEREST.lat, EVEREST.lon, 4, constantTile(5200));
    seedAt(provider, EVEREST.lat, EVEREST.lon, 10, constantTile(8848));

    expect(provider.getHeightAt(EVEREST.lat, EVEREST.lon)).toBeCloseTo(8848, 6);
  });

  it("keeps using real DEM at a point the fine tile does not cover", () => {
    const { provider } = makeProvider();
    seedAt(provider, EVEREST.lat, EVEREST.lon, 4, constantTile(5200));
    seedAt(provider, EVEREST.lat, EVEREST.lon, 10, constantTile(8848));

    // Half a degree away is outside the zoom 10 tile but inside the zoom 4 one.
    const away = provider.getHeightAt(EVEREST.lat + 0.5, EVEREST.lon + 0.5);
    expect(away).not.toBe(FALLBACK_HEIGHT);
    expect(away).toBeCloseTo(5200, 6);
  });

  it("interpolates between DEM pixels instead of stepping between them", () => {
    // Source and target resolution are equal, so no procedural detail is added
    // and this measures the interpolation alone.
    const { provider } = makeProvider({ maxMercatorZoom: 10, pinnedZoom: 10 });
    seedRampBlock(provider, EVEREST.lat, EVEREST.lon, 10);

    // Two DEM pixels' worth of longitude at zoom 10.
    const degreesPerPixel = 360 / (Math.pow(2, 10) * TILE);
    const samples: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      samples.push(
        provider.getHeightAt(EVEREST.lat, EVEREST.lon + (i / 11) * 2 * degreesPerPixel)
      );
    }

    // Nearest-neighbour sampling would produce two or three flat plateaus here.
    // Bilinear produces a strictly increasing ramp.
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i]).toBeGreaterThan(samples[i - 1]);
    }
    // ...and the total rise matches the ~2 m the ramp actually climbs.
    expect(samples[samples.length - 1] - samples[0]).toBeGreaterThan(1);
    expect(samples[samples.length - 1] - samples[0]).toBeLessThan(3);
  });

  it("generates tiles from the same surface ground collision uses", async () => {
    const { provider, fallback } = makeProvider();
    seedAt(provider, EVEREST.lat, EVEREST.lon, 4, constantTile(5200));

    // A zoom 8 quadtree tile that lands on Everest. Its own DEM level is not
    // resident, so it must resolve down the hierarchy rather than give up.
    const zoom = 8;
    const tiles = Math.pow(2, zoom);
    const key = {
      zoom,
      x: Math.floor(((EVEREST.lon + 180) / 360) * tiles),
      y: Math.floor(((90 - EVEREST.lat) / 180) * tiles)
    };

    const data = await provider.getElevationTile(key);
    expect(fallback.tileRequests).toBe(0);

    // Every vertex inside the seeded coarse tile agrees with getHeightAt.
    let index = 0;
    let compared = 0;
    for (let r = 0; r < data.height; r += 1) {
      const v = r / (data.height - 1);
      const lat = data.bounds.maxLat - v * (data.bounds.maxLat - data.bounds.minLat);
      for (let c = 0; c < data.width; c += 1) {
        const u = c / (data.width - 1);
        const lon = data.bounds.minLon + u * (data.bounds.maxLon - data.bounds.minLon);
        if (provider.getHeightAt(lat, lon) !== FALLBACK_HEIGHT) {
          expect(data.elevations[index]).toBeCloseTo(5200, 3);
          compared += 1;
        }
        index += 1;
      }
    }
    expect(compared).toBeGreaterThan(0);
  });

  it("falls back wholesale only when the hierarchy has nothing", async () => {
    const { provider, fallback } = makeProvider();
    await provider.getElevationTile({ zoom: 8, x: 10, y: 10 });
    expect(fallback.tileRequests).toBe(1);
  });

  it("backs failed loads off and retries instead of pinning null forever", async () => {
    let now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetchMock);
    const { provider } = makeProvider({ network: true });
    const load = (provider as unknown as { loadMercTile(id: string): Promise<Int16Array | null> }).loadMercTile.bind(provider);
    await load("8/1/2");
    await load("8/1/2");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now += 10_001;
    await load("8/1/2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("TerrainDetail — slope-conditioned super-resolution", () => {
  it("adds nothing on flat ground, so runways stay landable", () => {
    const sourceMpp = mercatorMetersPerPixel(5, EVEREST.lat);
    const targetMpp = mercatorMetersPerPixel(14, EVEREST.lat);
    expect(proceduralDetail(EVEREST.lat, EVEREST.lon, 0, sourceMpp, targetMpp)).toBe(0);
  });

  it("adds nothing when the source level already resolves the target", () => {
    const mpp = mercatorMetersPerPixel(12, EVEREST.lat);
    expect(proceduralDetail(EVEREST.lat, EVEREST.lon, 0.4, mpp, mpp)).toBe(0);
  });

  it("scales amplitude with the measured slope", () => {
    const sourceMpp = mercatorMetersPerPixel(5, EVEREST.lat);
    const targetMpp = mercatorMetersPerPixel(12, EVEREST.lat);
    const gentle = Math.abs(
      proceduralDetail(EVEREST.lat, EVEREST.lon, 0.05, sourceMpp, targetMpp)
    );
    const steep = Math.abs(
      proceduralDetail(EVEREST.lat, EVEREST.lon, 0.5, sourceMpp, targetMpp)
    );
    expect(steep).toBeGreaterThan(gentle * 5);
  });

  it("saturates on cliffs rather than running away", () => {
    expect(slopeFactor(0.3)).toBeCloseTo(0.3, 6);
    expect(slopeFactor(50)).toBe(slopeFactor(3));
  });

  it("is deterministic — the same point always gets the same detail", () => {
    const sourceMpp = mercatorMetersPerPixel(5, EVEREST.lat);
    const targetMpp = mercatorMetersPerPixel(12, EVEREST.lat);
    const a = proceduralDetail(EVEREST.lat, EVEREST.lon, 0.4, sourceMpp, targetMpp);
    const b = proceduralDetail(EVEREST.lat, EVEREST.lon, 0.4, sourceMpp, targetMpp);
    expect(a).toBe(b);
  });

  it("shrinks as finer real data arrives, so coarse converges on fine", () => {
    // The same point sampled from progressively finer DEM levels: each level
    // resolves more of the terrain itself, so less has to be synthesised. This
    // is what makes a streaming tile settle rather than pop.
    const targetMpp = mercatorMetersPerPixel(14, EVEREST.lat);
    const magnitudes = [5, 8, 11].map((zoom) =>
      Math.abs(
        proceduralDetail(
          EVEREST.lat,
          EVEREST.lon,
          0.4,
          mercatorMetersPerPixel(zoom, EVEREST.lat),
          targetMpp
        )
      )
    );

    expect(magnitudes[0]).toBeGreaterThan(magnitudes[1]);
    expect(magnitudes[1]).toBeGreaterThan(magnitudes[2]);
  });
});

describe("Mercator projection helpers", () => {
  it("puts Everest in the expected tile at each zoom", () => {
    // Zoom 0 is the single world tile; deeper zooms must nest inside it.
    expect(mercatorTileSample(EVEREST.lat, EVEREST.lon, 0).id).toBe("0/0/0");

    for (let z = 1; z <= 12; z += 1) {
      const coarse = mercatorTileSample(EVEREST.lat, EVEREST.lon, z - 1).id.split("/");
      const fine = mercatorTileSample(EVEREST.lat, EVEREST.lon, z).id.split("/");
      expect(Math.floor(Number(fine[1]) / 2)).toBe(Number(coarse[1]));
      expect(Math.floor(Number(fine[2]) / 2)).toBe(Number(coarse[2]));
    }
  });

  it("reports ground resolution that halves per zoom level", () => {
    const z10 = mercatorMetersPerPixel(10, 0);
    const z11 = mercatorMetersPerPixel(11, 0);
    expect(z10 / z11).toBeCloseTo(2, 6);
    // Zoom 0 at the equator is the whole world across 256 pixels.
    expect(mercatorMetersPerPixel(0, 0)).toBeCloseTo(40_075_016.686 / 256, 3);
  });

  it("shrinks ground resolution toward the poles", () => {
    expect(mercatorMetersPerPixel(10, 60)).toBeLessThan(mercatorMetersPerPixel(10, 0));
  });
});
