/**
 * Jet Legends frame-cost simulation — headless, no rendering, no screenshots.
 *
 * Runs the game's own world code (road renderer, building admission, traffic,
 * OSM coverage index) and Cesium 1.129's own CPU paths (terrain picking,
 * height-reference clamping, primitive events) against a scene with no GPU,
 * on NYC-density synthetic data. GPU passes the CPU cannot execute are counted
 * exactly (classification fragments by software rasterisation, cloud texture
 * fetches, post-processing bytes) and converted to milliseconds under the
 * stated assumptions in harness/gpuModel.ts.
 *
 *   npm run perf:sim
 *
 * Writes tools/perf-sim/out/report.json and report.md.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BillboardCollection,
  Cartesian3,
  Cartographic,
  Color,
  DistanceDisplayCondition,
  Event,
  HeightReference,
  Model,
  SceneMode
} from "cesium";
import { buildBuildingChunkGlb } from "../../src/cesium/buildings/buildBuildingChunkGlb";
import { ProceduralBuildingRenderer } from "../../src/cesium/buildings/ProceduralBuildingRenderer";
import { OsmBuildingCoverageIndex } from "../../src/cesium/buildings/OsmBuildingCoverageIndex";
import { ProceduralRoadRenderer, createRoadTrafficStreams } from "../../src/world/roads";
import type { BuildingInstance } from "../../src/cesium/buildings/BuildingTypes";
import { ContextLimits } from "./harness/cesiumInternals";
import { buildTerrainMesh, createFakeScene, createRealGlobePick, inertPrimitive, type PickCounters } from "./harness/fakeScene";
import { MIDTOWN, manhattanBuildings, manhattanRoads, mulberry32 } from "./harness/nyc";
import { rasterizeWalls, type Camera } from "./harness/classificationRaster";
import { selectRoadWalls } from "./harness/roadWalls";
import {
  DISPLAYS,
  GPU_ASSUMPTIONS,
  cloudWork,
  devicePixels,
  frameBudgetMs,
  msForFragments,
  overlayPostWork
} from "./harness/gpuModel";

const report: Record<string, unknown> = { generatedAt: new Date().toISOString(), gpuAssumptions: GPU_ASSUMPTIONS };
const markdown: string[] = [];
const OUT = join(dirname(fileURLToPath(import.meta.url)), "out");

function admissionShare(samples: { ms: number }[], free: number[]): number {
  return Math.max(0, median(samples.map((sample) => sample.ms)) - median(free));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function time(run: () => void, repeat = 5): number {
  const samples: number[] = [];
  for (let index = 0; index < repeat; index += 1) {
    const started = performance.now();
    run();
    samples.push(performance.now() - started);
  }
  return median(samples);
}

const fmt = (value: number, digits = 2) => value.toFixed(digits);

class SilentWorker {
  onmessage: unknown = null;
  onerror: unknown = null;
  postMessage(): void {}
  terminate(): void {}
}

/** Enough of a 2D canvas for the sprite generators; nothing is drawn. */
function fakeCanvas() {
  const context = new Proxy(
    { createRadialGradient: () => ({ addColorStop: () => undefined }) } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : () => undefined) }
  );
  return { width: 0, height: 0, getContext: () => context };
}

function installBrowserStubs(): void {
  // No WebGL context ever initialises these; Cesium validates line widths against them.
  ContextLimits._minimumAliasedLineWidth = 1;
  ContextLimits._maximumAliasedLineWidth = 64;
  vi.stubGlobal("document", { createElement: () => fakeCanvas() });
  vi.stubGlobal("Worker", SilentWorker);
  vi.stubGlobal("navigator", { hardwareConcurrency: 8 });
  (globalThis as { window?: unknown }).window = {
    location: { search: "" },
    localStorage: { getItem: () => null, setItem: () => undefined }
  };
}

// Shared terrain. Cesium World Terrain is an adaptive TIN, so a flat Manhattan
// leaf can be far sparser than a 65-post grid. The CPU probes use the 33-post
// mesh (2.3k triangles) as typical; P1 gives the linear range either side.
const TERRAIN_17 = buildTerrainMesh({ posts: 17, level: 15, ...MIDTOWN });
const TERRAIN_33 = buildTerrainMesh({ posts: 33, level: 15, ...MIDTOWN });
const TERRAIN_65 = buildTerrainMesh({ posts: 65, level: 15, ...MIDTOWN });
const TYPICAL = TERRAIN_33;


describe("Jet Legends frame-cost simulation", () => {
  installBrowserStubs();

  it("P1 terrain height sampling: Cesium globe.getHeight cost", () => {
    const rows: Record<string, number>[] = [];
    for (const [label, terrain] of [
      ["17 posts", TERRAIN_17],
      ["33 posts", TERRAIN_33],
      ["65 posts", TERRAIN_65]
    ] as const) {
      const counters: PickCounters = { globeGetHeight: 0, trianglesTested: 0, heightCallbacksRegistered: 0, primitiveWalks: 0 };
      const pick = createRealGlobePick(terrain.mesh, counters, terrain.rectangle);
      const random = mulberry32(3);
      const points = Array.from({ length: 2_000 }, () => {
        const longitude = terrain.rectangle.west + random() * terrain.rectangle.width;
        const latitude = terrain.rectangle.south + random() * terrain.rectangle.height;
        return new Cartographic(longitude, latitude);
      });
      let hits = 0;
      const ms = time(() => {
        for (const point of points) if (pick(point) !== undefined) hits += 1;
      }, 3);
      const micros = (ms * 1000) / points.length;
      rows.push({ posts: Number(label.split(" ")[0]), triangles: terrain.triangles, microsPerCall: micros });
      expect(hits).toBeGreaterThan(0);
    }
    report.terrainPick = rows;
    markdown.push(
      "## P1 — `globe.getHeight` is a brute-force mesh scan",
      "",
      "Cesium 1.129 `Globe.getHeight` walks to the deepest loaded tile and ray-tests **every triangle** of it (`GlobeSurfaceTile.prototype.pick`). Measured with the real function on real Cesium heightmap meshes:",
      "",
      "| Leaf mesh | Triangles | µs per call |",
      "| --- | ---: | ---: |",
      ...rows.map((row) => `| ${row.posts} posts${row.posts === 33 ? " (typical, used below)" : ""} | ${row.triangles.toLocaleString()} | ${fmt(row.microsPerCall, 1)} |`),
      "",
      "Cost is linear in the leaf's triangle count; everything below that calls `getHeight` scales with it.",
      ""
    );
  });

  it("P2 building admission: one 7,500-building tile, main thread", async () => {
    vi.spyOn(Model, "fromGltfAsync").mockImplementation(
      async () => inertPrimitive() as unknown as Model
    );
    const counters: PickCounters = { globeGetHeight: 0, trianglesTested: 0, heightCallbacksRegistered: 0, primitiveWalks: 0 };
    const getHeight = createRealGlobePick(TYPICAL.mesh, counters, TYPICAL.rectangle);
    const viewer = {
      scene: {
        primitives: { add: (x: unknown) => x, remove: () => true },
        globe: { getHeight },
        // Obstruction-light billboards read the scene mode on add.
        frameState: { mode: SceneMode.SCENE3D },
        postRender: { addEventListener: () => () => undefined }
      }
    };
    const samples: { ms: number; picks: number }[] = [];
    const unchanged: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const renderer = new ProceduralBuildingRenderer(viewer as never);
      const tile = manhattanBuildings(7_500, 11 + run);
      counters.globeGetHeight = 0;
      const started = performance.now();
      renderer.activateTile(`tile-${run}`, tile, false);
      samples.push({ ms: performance.now() - started, picks: counters.globeGetHeight });
      const again = performance.now();
      renderer.activateTile(`tile-${run}`, tile, false);
      unchanged.push(performance.now() - again);
      renderer.destroy();
    }
    // Same admission with height sampling made free: what remains is the rest of the work.
    const freeHeightViewer = {
      scene: { ...viewer.scene, globe: { getHeight: () => 12 } }
    };
    const freeHeight: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const renderer = new ProceduralBuildingRenderer(freeHeightViewer as never);
      const tile = manhattanBuildings(7_500, 41 + run);
      const started = performance.now();
      renderer.activateTile(`free-${run}`, tile, false);
      freeHeight.push(performance.now() - started);
      renderer.destroy();
    }
    const massing: BuildingInstance[] = Array.from({ length: 7_500 }, (_, index) => ({
      eastMeters: (index % 90) * 25,
      northMeters: Math.floor(index / 90) * 25,
      baseHeightMeters: 0,
      widthMeters: 18,
      depthMeters: 20,
      heightMeters: 40,
      headingRadians: 0.5,
      stableSeed: index
    }));
    const glbMs = time(() => buildBuildingChunkGlb(massing), 5);
    const admission = median(samples.map((sample) => sample.ms));
    const picks = samples[0].picks;
    report.buildingAdmission = {
      buildings: 7_500,
      admissionMs: admission,
      terrainPicks: picks,
      terrainPickShareMs: admissionShare(samples, freeHeight),
      pickMicrosPerBuilding: (admissionShare(samples, freeHeight) * 1000) / picks,
      massingGlbMs: glbMs,
      unchangedReadmissionMs: median(unchanged),
      admissionWithFreeHeightMs: median(freeHeight)
    };
    markdown.push(
      "## P2 — Building admission is a single-frame main-thread stall",
      "",
      "`ProceduralBuildingRenderer.activateTile` (real code) on one admission job of 7,500 buildings — the `MAX_BUILDING_IDENTITIES_PER_ADMISSION` cap. `SemanticCivilizationSystem.update` runs one of these per frame.",
      "",
      "| Measure | Value |",
      "| --- | ---: |",
      `| Whole admission (one frame) | **${fmt(admission, 1)} ms** |`,
      `| \`globe.getHeight\` calls inside it | ${picks.toLocaleString()} (one per building + tile origin) |`,
      `| …their share (whole − free-height variant) | ${fmt(admissionShare(samples, freeHeight), 1)} ms |`,
      `| Same admission with height sampling free (O(1)) | ${fmt(median(freeHeight), 1)} ms |`,
      `| Massing GLB built synchronously (\`generateImmediateMassingChunk\`) | ${fmt(glbMs, 1)} ms |`,
      `| Re-admission, unchanged signature (OSM coverage revision) | ${fmt(median(unchanged), 1)} ms |`,
      "",
      "Massing chunks also bypass `acquireUploadSlot`, so the one-upload-per-frame throttle never applies to them: their `Model.fromGltfAsync` parse and GPU upload land on the next frames unthrottled.",
      ""
    );
    vi.restoreAllMocks();
    installBrowserStubs();
  });

  it("P3 street lamps: RELATIVE_TO_GROUND billboards", () => {
    const lampCount = 1_257; // F2-measured ULTRA night road lights, Midtown 2,000 ft
    const residentPrimitives = 250; // road batches x tiles + building chunks + airport + OSM
    const fake = createFakeScene(TYPICAL.mesh, residentPrimitives, TYPICAL.rectangle);
    const collection = new BillboardCollection({ scene: fake.scene as never });
    const random = mulberry32(5);
    const rect = TYPICAL.rectangle;
    const lampPosition = () =>
      Cartesian3.fromRadians(rect.west + random() * rect.width, rect.south + random() * rect.height, 0.12);
    const createStarted = performance.now();
    for (let index = 0; index < lampCount; index += 1) {
      collection.add({
        position: lampPosition(),
        width: 2.5,
        height: 2.5,
        color: Color.fromCssColorString("#ffd59a").withAlpha(0.8),
        heightReference: HeightReference.RELATIVE_TO_GROUND,
        disableDepthTestDistance: 8_000,
        distanceDisplayCondition: new DistanceDisplayCondition(0, 6_000)
      });
    }
    const createMs = performance.now() - createStarted;
    const added = (fake.primitives as unknown as { primitiveAdded: Event }).primitiveAdded;
    const removed = (fake.primitives as unknown as { primitiveRemoved: Event }).primitiveRemoved;
    const listeners = added.numberOfListeners + removed.numberOfListeners;
    // Every road rebuild / building chunk add+remove now raises both events into every lamp.
    const churn = time(() => {
      for (let index = 0; index < 50; index += 1) {
        const primitive = inertPrimitive();
        fake.primitives.add(primitive);
        fake.primitives.remove(primitive);
      }
    }, 5) / 50;
    // Retiring one tile's lamps: each removeEventListener is a linear scan.
    const tileLamps = 200;
    const teardownStarted = performance.now();
    for (let index = 0; index < tileLamps; index += 1) collection.remove(collection.get(collection.length - 1));
    const teardownMs = performance.now() - teardownStarted;

    const unclamped = new BillboardCollection();
    const unclampedMs = time(() => {
      unclamped.removeAll();
      for (let index = 0; index < lampCount; index += 1) {
        unclamped.add({ position: lampPosition(), width: 2.5, height: 2.5, color: Color.WHITE });
      }
    }, 3);
    report.streetLamps = {
      lamps: lampCount,
      residentPrimitives,
      createMs,
      sceneWalksDuringCreate: fake.counters.primitiveWalks,
      terrainPicksDuringCreate: fake.counters.globeGetHeight,
      terrainCallbacksRetained: fake.counters.heightCallbacksRegistered,
      sceneEventListenersAdded: listeners,
      primitiveAddRemoveMs: churn,
      tileTeardownMs: teardownMs,
      unclampedCreateMs: unclampedMs
    };
    markdown.push(
      "## P3 — Street lamps are height-clamped billboards",
      "",
      `\`ProceduralRoadRenderer\` creates every lamp with \`HeightReference.RELATIVE_TO_GROUND\`. In Cesium 1.129 each such billboard calls \`Scene.getHeight\` (walks **every** scene primitive and picks terrain), registers a terrain re-clamp callback, and adds a listener to the scene-wide \`primitiveAdded\` **and** \`primitiveRemoved\` events. Real Cesium code, ${lampCount.toLocaleString()} lamps, ${residentPrimitives} resident primitives:`,
      "",
      "| Measure | Value |",
      "| --- | ---: |",
      `| Create ${lampCount.toLocaleString()} clamped lamps | **${fmt(createMs, 1)} ms** |`,
      `| …same lamps with precomputed height, \`HeightReference.NONE\` | ${fmt(unclampedMs, 2)} ms |`,
      `| Scene-wide event listeners left behind | ${listeners.toLocaleString()} |`,
      `| Cost of *every* later \`primitives.add\` + \`remove\` pair | ${fmt(churn * 1000, 0)} µs |`,
      `| Retire one tile's ${tileLamps} lamps (O(N²) listener removal) | ${fmt(teardownMs, 1)} ms |`,
      `| Terrain re-clamp callbacks kept alive | ${fake.counters.heightCallbacksRegistered.toLocaleString()} |`,
      "",
      "The retained terrain callbacks are re-run by `QuadtreePrimitive.updateHeights` whenever a finer terrain tile loads, inside a 2 ms-per-frame slice Cesium reserves for it — continuously, because low-level flight is continuous terrain refinement.",
      ""
    );
  });

  it("P4 traffic: 10 Hz position tick", () => {
    const counters: PickCounters = { globeGetHeight: 0, trianglesTested: 0, heightCallbacksRegistered: 0, primitiveWalks: 0 };
    const viewer = {
      scene: {
        primitives: { add: (x: unknown) => x, remove: () => true },
        groundPrimitives: { add: (x: unknown) => x, remove: () => true },
        globe: { getHeight: createRealGlobePick(TYPICAL.mesh, counters, TYPICAL.rectangle) },
        camera: { positionWC: new Cartesian3() }
      },
      camera: { positionWC: new Cartesian3() }
    };
    const renderer = new ProceduralRoadRenderer(viewer as never);
    const { tile } = manhattanRoads(3_000, 9);
    const streams = createRoadTrafficStreams(tile, 18.5, 1, 1, 1_200);
    const traffic = new BillboardCollection();
    for (let index = 0; index < streams.length * 2; index += 1) traffic.add({ position: new Cartesian3(1, 1, 1) });
    const internals = renderer as unknown as {
      tiles: Map<string, unknown>;
      trafficSystem: { update(dt: number): void };
      updateTrafficPositions(state: unknown): void;
    };
    internals.tiles.set("traffic", {
      traffic,
      trafficStreams: streams,
      materializedRepresentationTier: "FULL_METRIC"
    });
    const state = { nightFactor: 0.9, trafficWeight: 0.8 };
    internals.updateTrafficPositions(state); // warm the height cache like a settled frame
    const misses = counters.globeGetHeight;
    const tick = time(() => {
      internals.trafficSystem.update(0.1);
      internals.updateTrafficPositions(state);
    }, 9);
    // One simulated minute of ticks, then the settled cost once the per-cell cache is warm.
    for (let index = 0; index < 600; index += 1) {
      internals.trafficSystem.update(0.1);
      internals.updateTrafficPositions(state);
    }
    const warmPicksBefore = counters.globeGetHeight;
    const warmTick = time(() => {
      internals.trafficSystem.update(0.1);
      internals.updateTrafficPositions(state);
    }, 21);
    const warmMissesPerTick = (counters.globeGetHeight - warmPicksBefore) / 21;
    report.traffic = {
      streams: streams.length,
      billboardsMovedPerTick: streams.length * 2,
      tickMs: tick,
      warmTickMs: warmTick,
      warmMissesPerTick,
      coldCacheTerrainPicks: misses,
      tickHz: 10
    };
    markdown.push(
      "## P4 — Traffic moves at 10 Hz on the CPU",
      "",
      `\`updateTrafficPositions\` (real code) for ${streams.length.toLocaleString()} streams: it re-samples every vehicle, builds two \`toFixed(4)\` string keys per light, allocates a new \`Cartesian3\` per light and writes ${(streams.length * 2).toLocaleString()} billboard positions, which re-uploads the collection's vertex buffer.`,
      "",
      "| Measure | Value |",
      "| --- | ---: |",
      `| One tick in the first second after a tile activates | **${fmt(tick, 1)} ms** |`,
      `| One tick after a simulated minute (cache warm) | ${fmt(warmTick, 2)} ms (${fmt(warmMissesPerTick, 1)} terrain picks/tick) |`,
      `| Terrain picks on the very first tick | ${misses.toLocaleString()} |`,
      "",
      "Each vehicle that crosses into a new ~11 m cache cell pays one full `globe.getHeight`; misses where no mesh is loaded return `undefined` and are never cached, so they repeat every tick.",
      "",
      "At 120 Hz the cars visibly step every 12th frame (motion at 10 Hz is judder), and the tick lands as a periodic spike on one frame in twelve instead of being spread.",
      ""
    );
  });

  it("P5 premium OSM coverage index: first sight of a tile", () => {
    const tileVisible = new Event();
    const tileUnload = new Event();
    const index = new OsmBuildingCoverageIndex({ tileVisible, tileUnload } as never);
    const PROPERTY_IDS = [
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
      getFeature: (featureIndex: number) => ({
        getPropertyIds: () => PROPERTY_IDS,
        getProperty: (property: string) =>
          property === "elementId"
            ? offset + featureIndex
            : property === "elementType"
              ? "way"
              : property === "height"
                ? 30
                : "x"
      })
    });
    const features = 1_500;
    const first = time(() => {
      tileVisible.raiseEvent({ content: content(features, Math.random() * 1e9) });
    }, 5);
    const visible = Array.from({ length: 150 }, (_, tile) => ({ content: content(features, tile * 10_000) }));
    for (const tile of visible) tileVisible.raiseEvent(tile);
    const steady = time(() => {
      for (const tile of visible) tileVisible.raiseEvent(tile);
    }, 9);
    report.osmCoverage = { featuresPerTile: features, firstSightMs: first, steadyFrameMsFor150Tiles: steady, revision: index.revision };
    markdown.push(
      "## P5 — Premium OSM identity scan runs inside Cesium's render",
      "",
      `\`OsmBuildingCoverageIndex\` listens to \`tileVisible\`, which Cesium raises for every visible tile **inside \`scene.render()\`**. The first sighting of a tile scans every feature (builds a Map of all properties per feature, regex-tests each id). Real code, ${features.toLocaleString()} features per tile:`,
      "",
      "| Measure | Value |",
      "| --- | ---: |",
      `| First sighting of one tile | **${fmt(first, 2)} ms** |`,
      `| Steady state, 150 visible tiles (WeakMap hit per tile per frame) | ${fmt(steady, 3)} ms |`,
      "",
      "Every first sighting that adds an identity bumps `revision`, which re-queues **every** active building tile for re-admission (P2's re-admission cost, one per frame).",
      ""
    );
  });

  it("P6 road tile rebuild: full geometry on the main thread", () => {
    const counters: PickCounters = { globeGetHeight: 0, trianglesTested: 0, heightCallbacksRegistered: 0, primitiveWalks: 0 };
    const getHeight = createRealGlobePick(TYPICAL.mesh, counters, TYPICAL.rectangle);
    const collection = () => ({ add: (x: unknown) => x, remove: () => true, contains: () => true, removeAll: () => undefined });
    const viewer = {
      scene: {
        primitives: collection(),
        groundPrimitives: collection(),
        globe: { getHeight },
        camera: { positionWC: new Cartesian3(), directionWC: new Cartesian3(1, 0, 0) }
      },
      camera: { positionWC: new Cartesian3(), directionWC: new Cartesian3(1, 0, 0) }
    };
    const samples: number[] = [];
    const picks: number[] = [];
    let segments = 0;
    for (let run = 0; run < 3; run += 1) {
      const renderer = new ProceduralRoadRenderer(viewer as never);
      Object.defineProperty(renderer, "isolation", {
        value: Object.freeze({
          surfaces: true,
          glow: true,
          lamps: false, // measured in P3 (needs a scene for clamping)
          traffic: false, // measured in P4
          connectors: true,
          bridges: false,
          shoulders: true,
          markings: true
        }),
        configurable: true
      });
      const internals = renderer as unknown as {
        state: unknown;
        worldRelevanceArm: string;
        tiles: Map<string, Record<string, unknown>>;
        rebuild(tile: unknown, mpp: number, mode: string): void;
      };
      internals.state = {
        quality: "ultra",
        nightFactor: 0.9,
        localLightInteractionWeight: 0.6,
        majorRoadGlowWeight: 0.5,
        localRoadGlowWeight: 0.4,
        groundMetresPerPixel: 0.49,
        atmosphericScatter: 0.4,
        regionalEmission: 0.8,
        streetLampWeight: 0.6,
        trafficWeight: 0.6,
        localTimeHours: 22.8
      };
      // One road render tile (~1.85 km square) of Midtown grid.
      const { tile } = manhattanRoads(1_850, 21 + run);
      segments = tile.segments.length;
      renderer.activateTile("road", tile, 0.49);
      const rendered = internals.tiles.get("road")!;
      rendered.nearDetail = true;
      rendered.relevanceBand = "CORE";
      counters.globeGetHeight = 0;
      const started = performance.now();
      internals.rebuild(rendered, 0.49, "full");
      samples.push(performance.now() - started);
      picks.push(counters.globeGetHeight);
    }
    const rebuildMs = median(samples);
    // Same rebuild with free height sampling.
    const free: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      viewer.scene.globe.getHeight = (() => 12) as never;
      const renderer = new ProceduralRoadRenderer(viewer as never);
      Object.defineProperty(renderer, "isolation", {
        value: Object.freeze({ surfaces: true, glow: true, lamps: false, traffic: false, connectors: true, bridges: false, shoulders: true, markings: true }),
        configurable: true
      });
      const internals = renderer as unknown as {
        state: unknown;
        tiles: Map<string, Record<string, unknown>>;
        rebuild(tile: unknown, mpp: number, mode: string): void;
      };
      internals.state = { quality: "ultra", nightFactor: 0.9, localLightInteractionWeight: 0.6, majorRoadGlowWeight: 0.5, localRoadGlowWeight: 0.4, groundMetresPerPixel: 0.49, atmosphericScatter: 0.4, regionalEmission: 0.8, streetLampWeight: 0.6, trafficWeight: 0.6, localTimeHours: 22.8 };
      const { tile } = manhattanRoads(1_850, 51 + run);
      renderer.activateTile("road", tile, 0.49);
      const rendered = internals.tiles.get("road")!;
      rendered.nearDetail = true;
      rendered.relevanceBand = "CORE";
      const started = performance.now();
      internals.rebuild(rendered, 0.49, "full");
      free.push(performance.now() - started);
    }
    viewer.scene.globe.getHeight = getHeight;
    report.roadRebuild = { segments, rebuildMs, rebuildFreeHeightMs: median(free), terrainPicks: median(picks), maxRebuildsPerFrame: 1 };
    markdown.push(
      "## P6 — Road tile rebuild is synchronous geometry + terrain sampling",
      "",
      `\`ProceduralRoadRenderer.rebuild(tile, mpp, "full")\` (real code) on one ${segments.toLocaleString()}-segment Midtown render tile in the near-detail band, Ultra, night. The metric ribbons sample \`globe.getHeight\` per unique vertex, and the ribbon/shoulder/marking batches are \`new Primitive({ asynchronous: false })\`, so Cesium additionally combines their geometry synchronously on the next \`scene.render()\` (not included below).`,
      "",
      "| Measure | Value |",
      "| --- | ---: |",
      `| One full rebuild (JS side only) | **${fmt(rebuildMs, 1)} ms** |`,
      `| Terrain picks inside it | ${median(picks).toLocaleString()} |`,
      `| Same rebuild with height sampling free | ${fmt(median(free), 1)} ms |`,
      "| Rebuilds per frame (production `persistent` arm) | 1 — the 2 ms budget is checked between rebuilds, and one rebuild is atomic |",
      ""
    );
  });

  it("P7 road classification volumes: GPU fill by software rasterisation", () => {
    const { local } = manhattanRoads(22_000, 31, { x: 0, y: 7_000 });
    const scenarios: { label: string; camera: Camera }[] = [
      { label: "Midtown 2,000 ft, night", camera: { altitudeMeters: 610, headingDegrees: 29, pitchDegrees: -12, verticalFovDegrees: 60, aspect: 16 / 9 } },
      { label: "Approach 500 ft, night", camera: { altitudeMeters: 152, headingDegrees: 29, pitchDegrees: -4, verticalFovDegrees: 60, aspect: 16 / 9 } },
      { label: "Cruise 10,000 ft, night", camera: { altitudeMeters: 3_048, headingDegrees: 29, pitchDegrees: -18, verticalFovDegrees: 60, aspect: 16 / 9 } }
    ];
    const display = DISPLAYS[0];
    const pixels = devicePixels(display);
    const rows: Record<string, unknown>[] = [];
    for (const scenario of scenarios) {
      const base = { camera: scenario.camera, cssHeight: display.cssHeight, devicePixelRatio: display.devicePixelRatio, quality: "ultra" as const, night: true };
      const selection = selectRoadWalls(local, base);
      const walls = [...selection.surfaceWalls, ...selection.glowWalls];
      const shipped = rasterizeWalls(walls, scenario.camera, 480, 270, display.cssHeight * display.devicePixelRatio);
      // Same walls if the volume only spanned Manhattan's real relief (−10 m … +120 m).
      const tight = selectRoadWalls(local, base, { bottom: -10, top: 120 });
      const tightCoverage = rasterizeWalls([...tight.surfaceWalls, ...tight.glowWalls], scenario.camera, 480, 270, display.cssHeight * display.devicePixelRatio);
      // Calibrated to the project's own Phase 3 F2 capture: 1,477 submitted
      // segments at Midtown 2,000 ft ULTRA. Water and sparser blocks make the
      // real frustum thinner than a full synthetic grid.
      const keepFraction = Math.min(1, 1_477 / Math.max(1, selection.groundPolylineSegments));
      const sample = mulberry32(77);
      const calibrated = selectRoadWalls(
        local.filter(() => sample() < keepFraction),
        base
      );
      const calibratedCoverage = rasterizeWalls(
        [...calibrated.surfaceWalls, ...calibrated.glowWalls],
        scenario.camera,
        480,
        270,
        display.cssHeight * display.devicePixelRatio
      );
      // Each batch is queued twice (terrain + 3D Tiles) when a tileset is present.
      const fragments = shipped.meanOverdraw * pixels;
      rows.push({
        scenario: scenario.label,
        groundMetresPerPixel: selection.groundMetresPerPixel,
        groundPolylineSegments: selection.groundPolylineSegments,
        glowWalls: selection.glowWalls.length,
        metricRibbonSegments: selection.metricRibbonSegments,
        cheapCorridorSegments: selection.cheapCorridorSegments,
        walls: walls.length,
        volumeBottom: selection.volumeHeights.bottom,
        volumeTop: selection.volumeHeights.top,
        meanOverdraw: shipped.meanOverdraw,
        p95Overdraw: shipped.p95Overdraw,
        coveredFraction: shipped.coveredFraction,
        terrainPassFragments: fragments,
        terrainPassMs: msForFragments(fragments),
        tilesetPassFragments: fragments,
        calibratedSegments: calibrated.groundPolylineSegments,
        calibratedMeanOverdraw: calibratedCoverage.meanOverdraw,
        calibratedMs: msForFragments(calibratedCoverage.meanOverdraw * pixels),
        tightHeightsMeanOverdraw: tightCoverage.meanOverdraw,
        tightHeightsMs: msForFragments(tightCoverage.meanOverdraw * pixels)
      });
    }
    report.classification = { display: display.label, rows };
    markdown.push(
      "## P7 — Road classification volumes: the GPU wall",
      "",
      "Every mid/far road and every night glow road is a `GroundPolylinePrimitive`. Cesium extrudes each vertex pair into a wall spanning `ApproximateTerrainHeights`' min→max for its rectangle, draws it with **no depth test and blending on**, and queues it twice (terrain pass + 3D-Tiles pass). Over Manhattan the shipped heights table returns:",
      "",
      `> **${fmt(rows[0].volumeBottom as number, 0)} m → +${fmt(rows[0].volumeTop as number, 0)} m** — every street becomes a ~${fmt(((rows[0].volumeTop as number) - (rows[0].volumeBottom as number)) / 1000, 1)} km tall wall, because the level-6 heights tile includes the Atlantic shelf.`,
      "",
      `Software-rasterised silhouettes (exact for this geometry), 22 km Manhattan grid, Ultra, night, ${display.label}, ${(pixels / 1e6).toFixed(1)} MP:`,
      "",
      "| Scenario | Ground-polyline segments / glow walls | Mean overdraw | p95 | Fragments per pass | Est. ms per pass | Calibrated to F2 count (1,477 seg) | Same roads, −10…+120 m volume |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...rows.map(
        (row) =>
          `| ${row.scenario} | ${(row.groundPolylineSegments as number).toLocaleString()} / ${(row.glowWalls as number).toLocaleString()} | **${fmt(row.meanOverdraw as number, 1)}×** | ${row.p95Overdraw}× | ${((row.terrainPassFragments as number) / 1e6).toFixed(0)} M | **${fmt(row.terrainPassMs as number, 1)}** | ${fmt(row.calibratedMeanOverdraw as number, 1)}× → ${fmt(row.calibratedMs as number, 1)} ms | ${fmt(row.tightHeightsMeanOverdraw as number, 1)}× → ${fmt(row.tightHeightsMs as number, 2)} ms |`
      ),
      "",
      `Fragments→ms at ${GPU_ASSUMPTIONS.classificationFragmentsPerSecond / 1e9} G fragments/s (generous; the shader reads the globe depth texture and most fragments are discarded after the work). The 3D-Tiles pass rasterises the same silhouettes again behind a stencil test. Above 2,500 m the policy switches CORE to cheap corridor polylines, which is why 10,000 ft and 38,000 ft hold frame rate and low-level city flight does not — matching the Phase 3/4.1.1 captures.`,
      "",
      `Note also \`roadPixelWidth(width, mpp)\` uses the **nadir** metres-per-pixel (${fmt(rows[0].groundMetresPerPixel as number, 2)} m/px at 2,000 ft) for roads up to 8 km away, so a distant avenue is drawn tens of pixels wide.`,
      ""
    );
  });

  it("P8 overlay and clouds: the Three.js canvas", () => {
    const rows = DISPLAYS.map((display) => {
      const post = overlayPostWork(display);
      const scattered = cloudWork(display, 0.35, 1.4, 0.35);
      const immersed = cloudWork(display, 1, 3, 0.6);
      return { display: display.label, megapixels: devicePixels(display) / 1e6, post, scattered, immersed };
    });
    report.overlay = rows;
    markdown.push(
      "## P8 — The overlay canvas: post-processing and clouds at full resolution",
      "",
      "The Three.js canvas is a second WebGL context composited over Cesium by the browser. At Ultra it runs RenderPass → UnrealBloom (5 mips) → vignette → SMAA (3 passes) → OutputPass into a 4× MSAA default framebuffer, all at up to DPR 2 — over a layer that is mostly transparent (aircraft, clouds, effects). The volumetric clouds are 24 boxes × 44 steps at full resolution with no reprojection.",
      "",
      "| Display | MP | Full-screen-equivalent passes | Post DRAM traffic/frame | Post ms | Clouds, scattered deck ahead | Clouds, flying through cumulus |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...rows.map(
        (row) =>
          `| ${row.display} | ${fmt(row.megapixels, 1)} | ${fmt(row.post.fullScreenPasses, 1)} | ${(row.post.bytesPerFrame / 1e6).toFixed(0)} MB | ${fmt(row.post.ms, 2)} | ${(row.scattered.fetchesPerFrame / 1e9).toFixed(2)} G fetches → ${fmt(row.scattered.ms, 1)} ms | ${(row.immersed.fetchesPerFrame / 1e9).toFixed(2)} G fetches → **${fmt(row.immersed.ms, 1)} ms** |`
      ),
      "",
      "Cloud cases: scattered = 35% of the screen behind 1.4 volumes on average, 35% of steps inside cloud; immersed = whole screen behind 3 overlapping volumes, 60% of steps inside cloud.",
      "",
      "Bloom, SMAA and vignette apply only to the overlay, never to the Cesium city lights underneath. That costs GPU time for a look the world layer cannot share.",
      ""
    );
  });

  it("P9 simulated 60 s low-level night flight over Manhattan", () => {
    const building = report.buildingAdmission as Record<string, number>;
    const lamps = report.streetLamps as Record<string, number>;
    const traffic = report.traffic as Record<string, number>;
    const osm = report.osmCoverage as Record<string, number>;
    const road = report.roadRebuild as Record<string, number>;
    const classification = (report.classification as { rows: Record<string, number>[] }).rows[0];
    const hz = 120;
    const frames = hz * 60;
    const speed = 250; // m/s, low-level fast jet
    const buildingsPerNewTile = 3_000; // conservative mean over dense and sparse z13 tiles
    const cpuBase = 4.0; // F2 "CPU frame after settle", ULTRA night, Phase 3
    const gpuBase = 11.0; // F4 imagery-only isolation, 91 fps (includes the overlay)

    interface Costs {
      label: string;
      admissionMs: number;
      readmissionMs: number;
      roadRebuildMs: number;
      lampCreateMsPerLamp: number;
      lampTeardownMs: number;
      reclampSliceMs: number;
      gpuRoadMs: number;
    }
    const perBuilding = building.pickMicrosPerBuilding / 1000;
    const freeAdmissionPerBuilding = building.admissionWithFreeHeightMs / building.buildings;
    const shipped: Costs = {
      label: "As shipped",
      admissionMs: buildingsPerNewTile * (perBuilding + freeAdmissionPerBuilding),
      readmissionMs: building.unchangedReadmissionMs,
      roadRebuildMs: road.rebuildMs,
      lampCreateMsPerLamp: lamps.createMs / lamps.lamps,
      lampTeardownMs: lamps.tileTeardownMs,
      reclampSliceMs: 2,
      // Calibrated terrain pass plus the stencil-tested 3D-Tiles pass at half cost.
      gpuRoadMs: classification.calibratedMs * 1.5
    };
    const baked: Costs = {
      label: "Heights baked into tiles, lamps unclamped, volumes bounded",
      admissionMs: buildingsPerNewTile * freeAdmissionPerBuilding,
      readmissionMs: building.unchangedReadmissionMs,
      roadRebuildMs: road.rebuildFreeHeightMs,
      lampCreateMsPerLamp: lamps.unclampedCreateMs / lamps.lamps,
      lampTeardownMs: 0.05,
      reclampSliceMs: 0,
      gpuRoadMs: classification.tightHeightsMs * 1.5
    };

    const simulate = (costs: Costs) => {
      const cpu = new Float64Array(frames).fill(cpuBase);
      const gpuFrame = gpuBase + costs.gpuRoadMs;
      const attribution: Record<string, number> = {};
      const add = (frame: number, ms: number, label: string) => {
        if (frame >= frames || ms <= 0) return;
        cpu[frame] += ms;
        attribution[label] = (attribution[label] ?? 0) + ms;
      };
      const random = mulberry32(99);
      const buildingRowEvery = Math.round((3_700 / speed) * hz); // z13 building tiles, radius-2 ring
      const roadRowEvery = Math.round((1_850 / speed) * hz); // ~1.85 km road render tiles
      for (let frame = 0; frame < frames; frame += 1) {
        if (frame % 12 === 0) add(frame, traffic.warmTickMs, "traffic tick (10 Hz, warm cache)");
        if (frame > 0 && frame % buildingRowEvery === 0) {
          for (let tile = 0; tile < 5; tile += 1) add(frame + tile, costs.admissionMs, "building admission (1 per frame)");
          for (let tile = 0; tile < 25; tile += 1) add(frame + 5 + tile, costs.readmissionMs, "building re-admission (OSM revision)");
        }
        if (frame > 0 && frame % roadRowEvery === 0) {
          for (let tile = 0; tile < 9; tile += 1) add(frame + tile, costs.roadRebuildMs, "road tile rebuild (1 per frame)");
          add(frame + 9, costs.lampCreateMsPerLamp * 420, "lamp creation (3 tiles x 140)");
          add(frame + 9, costs.lampTeardownMs * 2, "lamp teardown");
        }
        if (random() < 6 / hz) add(frame, osm.firstSightMs, "OSM first-sight scan");
        if (random() < 0.5) add(frame, costs.reclampSliceMs, "terrain re-clamp slice");
      }
      const frameMs = Array.from(cpu, (value) => Math.max(value, gpuFrame));
      const sorted = [...frameMs].sort((a, b) => a - b);
      const worst = sorted.slice(Math.floor(sorted.length * 0.99));
      const cpuSorted = Array.from(cpu).sort((a, b) => a - b);
      return {
        label: costs.label,
        gpuFrameMs: gpuFrame,
        gpuCeilingFps: 1000 / gpuFrame,
        cpuP50: cpuSorted[Math.floor(frames * 0.5)],
        cpuP99: cpuSorted[Math.floor(frames * 0.99)],
        cpuMax: cpuSorted[frames - 1],
        over120: frameMs.filter((value) => value > frameBudgetMs(120)).length,
        over60: frameMs.filter((value) => value > frameBudgetMs(60)).length,
        over50ms: frameMs.filter((value) => value > 50).length,
        stallSeconds: frameMs.filter((value) => value > 50).reduce((sum, value) => sum + value, 0) / 1000,
        onePercentLowFps: 1000 / (worst.reduce((sum, value) => sum + value, 0) / worst.length),
        attribution
      };
    };
    const results = [simulate(shipped), simulate(baked)];
    report.flight = { frames, targetHz: hz, speed, buildingsPerNewTile, results };
    const [a, b] = results;
    markdown.push(
      "## P9 — Composite: 60 s at 2,000 ft, 250 m/s, Ultra, night, 120 Hz target",
      "",
      `Measured costs from P2–P7 placed on the cadences the code actually uses: one building admission per frame (${buildingsPerNewTile.toLocaleString()} buildings per new z13 tile, a 5-tile row of the radius-2 ring every 3.7 km), one atomic road rebuild per frame (production \`persistent\` arm), 10 Hz traffic at its warm-cache cost, ~6 OSM first sightings per second, and Cesium's 2 ms re-clamp slice on half the frames. CPU base ${cpuBase} ms and GPU base ${gpuBase} ms are the project's own Phase 3 F2/F4 measurements. Steady-state costs only, so this is a lower bound.`,
      "",
      `| Result | ${a.label} | ${b.label} |`,
      "| --- | ---: | ---: |",
      `| GPU frame (base + road classification) | ${fmt(a.gpuFrameMs, 1)} ms → ${fmt(a.gpuCeilingFps, 0)} fps ceiling | ${fmt(b.gpuFrameMs, 1)} ms → ${fmt(b.gpuCeilingFps, 0)} fps ceiling |`,
      `| CPU frame p50 / p99 / max | ${fmt(a.cpuP50, 1)} / ${fmt(a.cpuP99, 1)} / **${fmt(a.cpuMax, 0)} ms** | ${fmt(b.cpuP50, 1)} / ${fmt(b.cpuP99, 1)} / ${fmt(b.cpuMax, 0)} ms |`,
      `| Frames over 8.33 ms (120 Hz) | ${a.over120.toLocaleString()} / ${frames.toLocaleString()} | ${b.over120.toLocaleString()} / ${frames.toLocaleString()} |`,
      `| Frames over 16.7 ms (60 Hz) | ${a.over60} | ${b.over60} |`,
      `| Hitches over 50 ms | ${a.over50ms} (${fmt(a.stallSeconds, 1)} s frozen) | ${b.over50ms} (${fmt(b.stallSeconds, 1)} s) |`,
      `| 1% low | **${fmt(a.onePercentLowFps, 1)} fps** | ${fmt(b.onePercentLowFps, 0)} fps |`,
      "",
      "CPU spike time by cause over the minute, as shipped (ms):",
      "",
      "| Cause | As shipped | Heights baked |",
      "| --- | ---: | ---: |",
      ...Object.keys(a.attribution)
        .sort((x, y) => a.attribution[y] - a.attribution[x])
        .map((label) => `| ${label} | ${fmt(a.attribution[label], 0)} | ${fmt(b.attribution[label] ?? 0, 0)} |`),
      "",
      "The right-hand column is not the target architecture — it only removes main-thread terrain picking and the oversized volumes. What remains (tens-of-ms admissions and rebuilds, a GPU frame that is still over 8.33 ms) is why the CPU work must also leave the frame entirely: worker-built, pre-grounded tiles uploaded in bounded slices.",
      ""
    );
    expect(a.over50ms).toBeGreaterThan(b.over50ms);
  });
});

afterAll(() => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(
    join(OUT, "report.md"),
    [
      "# Jet Legends frame-cost simulation",
      "",
      `Generated ${report.generatedAt as string} by \`npm run perf:sim\`. Headless: real game code and real Cesium CPU paths, no GPU.`,
      "",
      ...markdown
    ].join("\n")
  );
});
