/**
 * Jet Legends frame-cost gates: headless, no GPU, no screenshots.
 *
 * Runs the game's real world code on deterministic New York-density data and
 * fails when a hot path exceeds its budget. Timed budgets leave several times
 * the headroom over what this code measures on a development container and,
 * where the replaced approach was measured, sit below its cost, so they catch
 * a return of those approaches (per-point terrain picks, render-thread
 * admission, per-feature property scans, unbounded raster or light-field
 * work) rather than machine noise. Counted budgets (cloud samples) sit just
 * above their value.
 *
 *   npm run perf:sim
 *
 * Writes tools/perf-sim/out/report.json and report.md. The structural rules
 * (no terrain-classification primitives, no terrain picks per feature,
 * worker-safe bundles) are deterministic and run with every `npm test`, in
 * tests/unit/architectureGates.test.ts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Event } from "cesium";
import { afterAll, describe, expect, it } from "vitest";
import { OsmBuildingCoverageIndex } from "../../src/cesium/buildings/OsmBuildingCoverageIndex";
import { elevationPostsForLevel } from "../../src/cesium/elevation/TerrainElevationService";
import { imagePipelineFetchesPerFrame } from "../../src/cesium/post/CesiumImagePipeline";
import { CityLightField } from "../../src/cesium/lights/CityLightField";
import * as THREE from "three";
import { FloatingOrigin } from "../../src/game/FloatingOrigin";
import { TerrainCloudOccluder } from "../../src/game/TerrainCloudOccluder";
import { POOL_QUAD_SCALE } from "../../src/cesium/lights/CityLightShaders";
import { BuildingWorldHost } from "../../src/world/buildings/BuildingWorldHost";
import type { BuildingWorldEvent } from "../../src/world/buildings/BuildingWorldProtocol";
import {
  ElevationStore,
  geographicTileRectangle,
  geographicTilesCovering,
  type ElevationGrid,
  type TileAddress
} from "../../src/world/elevation/ElevationGrid";
import type { HydroGraphTile, HydroReach } from "../../src/world/hydrology/HydroGraph";
import type { HydroLakeTile } from "../../src/world/hydrology/HydroLakeField";
import type { SemanticTileAddress } from "../../src/world/semantic/SemanticWorld";
import { readUrbanConfig } from "../../src/world/urban/UrbanConfig";
import { CLOUD_QUALITY } from "../../src/world/weather/CloudLayer";
import { InlineWorldWorker } from "../../src/world/worker/WorldWorkerPool";
import { MIDTOWN, manhattanBuildings, manhattanRoads, mulberry32 } from "./harness/nyc";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "out");
const RELEASE = "perf-sim";

interface GateResult {
  gate: string;
  thread: "render" | "worker" | "GPU";
  measured: number;
  budget: number;
  unit: string;
  note: string;
}

const results: GateResult[] = [];

function gate(result: GateResult): void {
  results.push(result);
  expect(result.measured, `${result.gate}: ${result.note}`).toBeLessThanOrEqual(result.budget);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function timeMs(run: () => void, repeat = 7): number {
  const samples: number[] = [];
  for (let index = 0; index < repeat; index += 1) {
    const startedAt = performance.now();
    run();
    samples.push(performance.now() - startedAt);
  }
  return median(samples);
}

function mercatorTile(latitude: number, longitude: number, z: number): SemanticTileAddress {
  const count = 2 ** z;
  const sin = Math.sin((latitude * Math.PI) / 180);
  return {
    z,
    x: Math.floor(((longitude + 180) / 360) * count),
    y: Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * count)
  };
}

function envelope(kind: string, address: SemanticTileAddress, features: unknown[]) {
  return {
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind,
    address,
    overtureRelease: RELEASE,
    generatedAt: "2026-06-17T00:00:00Z",
    features
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/** Rolling ground with a few hundred metres of relief, posts like the real service. */
function terrainGrid(tile: TileAddress): ElevationGrid {
  const rectangle = geographicTileRectangle(tile);
  const posts = elevationPostsForLevel(tile.level);
  const heights = new Float32Array(posts * posts);
  for (let row = 0; row < posts; row += 1) {
    for (let column = 0; column < posts; column += 1) {
      const longitude = rectangle.west + ((rectangle.east - rectangle.west) * column) / (posts - 1);
      const latitude = rectangle.north - ((rectangle.north - rectangle.south) * row) / (posts - 1);
      heights[row * posts + column] =
        30 + 20 * Math.sin(longitude * 900) * Math.cos(latitude * 700);
    }
  }
  return { tile, rectangle, posts, heights, minimumHeight: 10, maximumHeight: 50 };
}

const MIDTOWN_BOX = {
  west: MIDTOWN.longitude - 0.05,
  south: MIDTOWN.latitude - 0.05,
  east: MIDTOWN.longitude + 0.05,
  north: MIDTOWN.latitude + 0.05
};

describe("Jet Legends frame-cost gates", () => {
  it("ground height on the render thread is an O(1) grid lookup", () => {
    const store = new ElevationStore();
    for (let level = 10; level <= 16; level += 1) {
      for (const tile of geographicTilesCovering(MIDTOWN_BOX, level)) store.put(terrainGrid(tile));
    }
    const random = mulberry32(3);
    const points = Array.from({ length: 200_000 }, () => [
      MIDTOWN_BOX.west + random() * (MIDTOWN_BOX.east - MIDTOWN_BOX.west),
      MIDTOWN_BOX.south + random() * (MIDTOWN_BOX.north - MIDTOWN_BOX.south)
    ]);
    let checksum = 0;
    const totalMs = timeMs(() => {
      for (const [longitude, latitude] of points)
        checksum += store.sample(longitude, latitude) ?? 0;
    }, 5);
    expect(checksum).not.toBe(0);
    gate({
      gate: "Ground height sample",
      thread: "render",
      measured: (totalMs / points.length) * 1_000,
      budget: 2,
      unit: "µs",
      note: `${store.size} resident grids; Cesium globe.getHeight costs ~275 µs (docs/PERFORMANCE_ROOT_CAUSES.md, P1)`
    });
  });

  it("the terrain that hides clouds costs a fraction of a millisecond a frame", () => {
    const store = new ElevationStore();
    for (let level = 9; level <= 13; level += 1) {
      for (const tile of geographicTilesCovering(
        {
          west: MIDTOWN.longitude - 0.9,
          south: MIDTOWN.latitude - 0.7,
          east: MIDTOWN.longitude + 0.9,
          north: MIDTOWN.latitude + 0.7
        },
        level
      )) {
        store.put(terrainGrid(tile));
      }
    }
    const occluder = new TerrainCloudOccluder(
      { sample: (longitude, latitude) => store.sample(longitude, latitude), prefetch: () => {} },
      new FloatingOrigin({ ...MIDTOWN, altitude: 0 }, 3_000)
    );
    const camera = new THREE.Vector3(0, 1_500, 0);
    const frames = 8 * 40;
    const startedAt = performance.now();
    for (let frame = 0; frame < frames; frame += 1) occluder.update(camera, 30);
    const perFrameMs = (performance.now() - startedAt) / frames;
    expect(occluder.rebuilds).toBeGreaterThan(30);
    gate({
      gate: "Terrain cloud occluder, per frame",
      thread: "render",
      measured: perFrameMs,
      budget: 0.3,
      unit: "ms",
      note: `${store.size} resident grids; a 1,921-vertex terrain proxy rebuilt every 8 frames`
    });
  });

  it("a 7,500-building tile is decoded, grounded, admitted and built in the worker", async () => {
    const tile = mercatorTile(MIDTOWN.latitude, MIDTOWN.longitude, 15);
    const body = JSON.stringify(envelope("buildings", tile, [manhattanBuildings(7_500, 11)]));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) =>
      String(url).includes(`/buildings/${tile.z}/${tile.x}/${tile.y}.json`)
        ? new Response(body, { headers: { "content-type": "application/json" } })
        : new Response("", { status: 404 })) as typeof fetch;
    try {
      const events: BuildingWorldEvent[] = [];
      const transferred = new Set<Transferable>();
      const host = new BuildingWorldHost((batch, transfer) => {
        events.push(...batch.events);
        for (const item of transfer) transferred.add(item);
      });
      host.handle({
        type: "configure",
        config: {
          manifest: {
            schemaVersion: 1,
            tileFormatVersion: 1,
            overtureRelease: RELEASE,
            overtureSchemaVersion: "v1",
            generatedAt: "2026-06-17T00:00:00Z",
            tileAddressing: "web-mercator-zxy",
            availableLevels: [15],
            themes: ["transportation", "buildings"],
            roads: { template: "https://world.test/roads/{z}/{x}/{y}.json", format: "json" },
            buildings: {
              template: "https://world.test/buildings/{z}/{x}/{y}.json",
              format: "json"
            },
            attribution: [],
            tileIndex: { buildings: [tile], roads: [] }
          },
          urbanConfig: readUrbanConfig({ VITE_URBAN_MODE: "legacy" }),
          osmTilesetPresent: false,
          isolation: {
            renderingSuppressed: false,
            drawSuppressed: false,
            massingOnly: false,
            buildingsUnstreamed: false,
            inert: false
          }
        },
        storage: {}
      });
      const tiers = new Set<string>();
      const chunks: { glb: ArrayBuffer }[] = [];
      let maximumTickMs = 0;
      const startedAt = performance.now();
      for (let tick = 1; tick <= 400 && tiers.size < 3; tick += 1) {
        const tickStartedAt = performance.now();
        host.handle({
          type: "frame",
          tick,
          budgetMs: 8,
          frame: {
            positions: [{ ...MIDTOWN, priority: 0, radius: 2, radiusMeters: 220_000 }],
            groundMetresPerPixel: 1,
            radius: 2,
            caps: {
              maxMassingInstances: 40_000,
              maxStructuralBuildings: 4_000,
              maxFullBuildings: 1_000,
              maxBuildingVertices: 3_000_000
            },
            uploadBacklog: 0
          }
        });
        maximumTickMs = Math.max(maximumTickMs, performance.now() - tickStartedAt);
        for (const event of events.splice(0)) {
          if (event.type === "ground:ensure") {
            host.handle({ type: "elevation:put", grids: event.tiles.map(terrainGrid) });
            host.handle({ type: "ground:settled", tiles: event.tiles });
          } else if (event.type === "chunk") {
            tiers.add(event.chunk.tier);
            chunks.push(event.chunk);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const totalMs = performance.now() - startedAt;
      expect([...tiers].sort()).toEqual(["full", "massing", "structural"]);
      // The render thread receives finished GLBs by transfer, never building data.
      expect(chunks.every((chunk) => transferred.has(chunk.glb))).toBe(true);
      gate({
        gate: "Dense tile to every tier",
        thread: "worker",
        measured: totalMs,
        budget: 1_000,
        unit: "ms",
        note: `7,500 buildings, ${chunks.length} chunk GLBs; off the render thread, bounds how soon a city appears`
      });
      gate({
        gate: "Longest building-world step",
        thread: "worker",
        measured: maximumTickMs,
        budget: 600,
        unit: "ms",
        note: "one admission of the whole tile is atomic by design; it never blocks a frame"
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("road raster tiles and light-field cells are bounded worker jobs", async () => {
    const leaf = mercatorTile(MIDTOWN.latitude, MIDTOWN.longitude, 14);
    const roads = manhattanRoads(2_000, 1).tile;
    const workers = new InlineWorldWorker(1, {
      fetchImpl: (async (url: string) =>
        String(url).includes(`/roads/${leaf.z}/${leaf.x}/${leaf.y}.json`)
          ? json(envelope("roads", leaf, [roads]))
          : json({}, 404)) as unknown as typeof fetch
    });
    workers.broadcast({
      type: "roads:configure",
      config: {
        endpoint: { template: "https://world.test/roads/{z}/{x}/{y}.json", format: "json" },
        overtureRelease: RELEASE,
        availableLevels: [14],
        globalAddressable: false
      }
    });
    const grids = geographicTilesCovering(MIDTOWN_BOX, 13).map(terrainGrid);
    workers.broadcast({ type: "elevation:put", grids });
    const paint = async (z: number) => {
      const tile = mercatorTile(MIDTOWN.latitude, MIDTOWN.longitude, z);
      const samples: number[] = [];
      let segments = 0;
      for (let run = 0; run < 7; run += 1) {
        const result = await workers.request({
          type: "roads:paint",
          tile,
          size: 256,
          style: "surface",
          leaves: [leaf]
        });
        samples.push(result.paintMs);
        segments = result.segments;
      }
      return { ms: median(samples.slice(1)), segments };
    };
    for (const [z, budget] of [
      [16, 2],
      [14, 4]
    ] as const) {
      const { ms, segments } = await paint(z);
      gate({
        gate: `Road raster tile, z${z}`,
        thread: "worker",
        measured: ms,
        budget,
        unit: "ms",
        note: `${roads.segments.length.toLocaleString()} segments in the leaf, ${segments.toLocaleString()} in the tile; path geometry only (no canvas in Node)`
      });
    }
    const cellSamples: number[] = [];
    let lamps = 0;
    let vehicles = 0;
    for (let run = 0; run < 3; run += 1) {
      const startedAt = performance.now();
      const cell = await workers.request({
        type: "lights:build",
        cell: leaf,
        leaves: [leaf],
        settlementIntensity: 1,
        regionalEmission: 1,
        traffic: true
      });
      cellSamples.push(performance.now() - startedAt);
      lamps = cell.lampCount;
      vehicles = cell.vehicleLightCount;
    }
    expect(lamps).toBeGreaterThan(0);
    // Each lamp's pool is an instanced quad in the ground plane, so its fill
    // is its ground area whatever the view angle.
    const pools = new CityLightField().state;
    const quadSide = 2 * POOL_QUAD_SCALE * pools.poolRadius;
    const extent = 2_000;
    gate({
      gate: "Light pool fragments per screen pixel of city",
      thread: "GPU",
      measured: (quadSide * quadSide * lamps) / (extent * extent),
      budget: 1,
      unit: "x",
      note: `${lamps.toLocaleString()} lamps over ${extent / 1_000} km x ${extent / 1_000} km of Manhattan-density streets, ${pools.poolRadius} m pools`
    });
    gate({
      gate: "City light-field cell",
      thread: "worker",
      measured: median(cellSamples),
      budget: 80,
      unit: "ms",
      note: `${lamps.toLocaleString()} lamps and ${vehicles.toLocaleString()} vehicle lights as GPU buffers`
    });
  });

  it("hydrology raster tiles are bounded worker jobs", async () => {
    const leaf = mercatorTile(45.2, 7.6, 8);
    const random = mulberry32(5);
    const reaches: HydroReach[] = Array.from({ length: 3_000 }, (_, index) => {
      const latitude = 44.4 + random() * 1.5;
      const longitude = 6.2 + random() * 2.6;
      return {
        id: `r${index}`,
        fromNodeId: `a${index}`,
        toNodeId: `b${index}`,
        streamOrder: 1 + (index % 8),
        coordinates: Array.from({ length: 14 }, (_, step) => ({
          latitude: latitude + step * 0.003,
          longitude: longitude + Math.sin(step) * 0.004
        }))
      };
    });
    const rivers: HydroGraphTile = {
      address: leaf,
      nodes: [],
      reaches,
      source: "fixture",
      generatedAt: "2026-01-01T00:00:00Z"
    };
    const lakes: HydroLakeTile = {
      address: leaf,
      source: "fixture",
      generatedAt: "2026-01-01T00:00:00Z",
      lakes: Array.from({ length: 400 }, (_, index) => {
        const latitude = 44.4 + random() * 1.5;
        const longitude = 6.2 + random() * 2.6;
        const radius = 0.005 + random() * 0.03;
        return {
          id: `l${index}`,
          sourceRecordId: `l${index}`,
          areaSquareKilometers: [1, 8, 40, 400][index % 4],
          polygons: [
            {
              outer: Array.from({ length: 41 }, (_, step) => ({
                latitude: latitude + Math.sin((step / 40) * 2 * Math.PI) * radius,
                longitude: longitude + Math.cos((step / 40) * 2 * Math.PI) * radius * 1.4
              }))
            }
          ]
        };
      })
    };
    const workers = new InlineWorldWorker(1, {
      fetchImpl: (async (url: string) =>
        String(url).includes("hydroRivers")
          ? json(envelope("hydroRivers", leaf, [rivers]))
          : json(envelope("hydroLakes", leaf, [lakes]))) as unknown as typeof fetch
    });
    workers.broadcast({
      type: "hydro:configure",
      config: {
        overtureRelease: RELEASE,
        rivers: {
          endpoint: { template: "https://world.test/hydroRivers/{z}/{x}/{y}.json", format: "json" },
          indexedAddresses: [leaf]
        },
        lakes: {
          endpoint: { template: "https://world.test/hydroLakes/{z}/{x}/{y}.json", format: "json" },
          indexedAddresses: [leaf]
        }
      }
    });
    for (const [z, budget] of [
      [9, 4],
      [12, 1]
    ] as const) {
      const tile = mercatorTile(45.2, 7.6, z);
      const samples: number[] = [];
      let drawn = 0;
      for (let run = 0; run < 7; run += 1) {
        const result = await workers.request({
          type: "hydro:paint",
          tile,
          size: 256,
          layers: { rivers: true, lakes: true },
          rivers: [leaf],
          lakes: [leaf]
        });
        samples.push(result.paintMs);
        drawn = result.rivers + result.lakes;
      }
      gate({
        gate: `Hydrology raster tile, z${z}`,
        thread: "worker",
        measured: median(samples.slice(1)),
        budget,
        unit: "ms",
        note: `3,000 reaches and 400 lakes in the leaf, ${drawn.toLocaleString()} drawn; path geometry only`
      });
    }
  });

  it("premium OSM coverage stays cheap inside Cesium's render", () => {
    const tileVisible = new Event();
    const tileUnload = new Event();
    const index = new OsmBuildingCoverageIndex({ tileVisible, tileUnload } as never);
    // The property schema of Cesium OSM Buildings features.
    const properties = [
      "cesium#estimatedHeight",
      "cesium#latitude",
      "cesium#longitude",
      "elementId",
      "elementType",
      "name",
      "building",
      "building:levels",
      "height",
      "roof:shape",
      "source",
      "addr:street",
      "addr:housenumber",
      "start_date"
    ];
    const content = (features: number, offset: number) => ({
      featuresLength: features,
      getFeature: (feature: number) => ({
        getPropertyIds: () => properties,
        getProperty: (property: string) =>
          property === "elementId"
            ? offset + feature
            : property === "elementType"
              ? "way"
              : property === "height"
                ? 30
                : "x"
      })
    });
    let offset = 0;
    const first = timeMs(() => {
      offset += 1_000_000;
      tileVisible.raiseEvent({ content: content(1_500, offset) });
    });
    const visible = Array.from({ length: 150 }, (_, tile) => ({
      content: content(1_500, tile * 10_000)
    }));
    for (const tile of visible) tileVisible.raiseEvent(tile);
    const steady = timeMs(() => {
      for (const tile of visible) tileVisible.raiseEvent(tile);
    }, 9);
    expect(index.revision).toBeGreaterThan(0);
    gate({
      gate: "OSM coverage, first sight of a tile",
      thread: "render",
      measured: first,
      budget: 4,
      unit: "ms",
      note: "1,500 features scanned once per tile, inside Cesium's render; reading every property of every feature cost 4.9 ms"
    });
    gate({
      gate: "OSM coverage, steady frame",
      thread: "render",
      measured: steady,
      budget: 0.15,
      unit: "ms",
      note: "150 visible tiles already seen"
    });
  });

  it("the world's image pipeline stays a few passes' worth of reads at 4K", () => {
    const builtInTone = 3_840 * 2_160;
    const fetches = imagePipelineFetchesPerFrame(3_840, 2_160, true);
    gate({
      gate: "Image pipeline texture reads per frame, 4K with bloom",
      thread: "GPU",
      measured: fetches / 1e6,
      budget: 120,
      unit: "M",
      note: `HDR bloom chain, tone curve and grade; Cesium's own tone stage reads ${(builtInTone / 1e6).toFixed(1)} M`
    });
  });

  it("clouds at Ultra stay within a fixed ray-march budget at 4K", () => {
    const ultra = CLOUD_QUALITY.ultra;
    const pixels = 3_840 * 2_160;
    const samples = pixels * ultra.resolution ** 2 * ultra.offscreenSteps;
    gate({
      gate: "Cloud ray-march samples per frame, Ultra 4K",
      thread: "GPU",
      measured: samples / 1e6,
      budget: 80,
      unit: "M",
      note: `${ultra.resolution} scale, ${ultra.offscreenSteps} steps, temporally accumulated; full resolution at ${ultra.steps} steps would be ${((pixels * ultra.steps) / 1e6).toFixed(0)} M`
    });
  });
});

afterAll(() => {
  mkdirSync(OUT, { recursive: true });
  const generatedAt = new Date().toISOString();
  writeFileSync(join(OUT, "report.json"), `${JSON.stringify({ generatedAt, results }, null, 2)}\n`);
  const format = (value: number) => (value < 10 ? value.toFixed(2) : value.toFixed(0));
  writeFileSync(
    join(OUT, "report.md"),
    [
      "# Frame-cost gates",
      "",
      `Generated ${generatedAt} by \`npm run perf:sim\`: real game code, headless, no GPU.`,
      "",
      "| Gate | Thread | Measured | Budget | Notes |",
      "| --- | --- | ---: | ---: | --- |",
      ...results.map(
        (result) =>
          `| ${result.gate} | ${result.thread} | ${format(result.measured)} ${result.unit} | ${format(result.budget)} ${result.unit} | ${result.note} |`
      ),
      ""
    ].join("\n")
  );
});
