import { afterEach, describe, expect, it, vi } from "vitest";
import { Model, type Viewer } from "cesium";
import { BuildingChunkUploader } from "../../src/cesium/buildings/BuildingChunkUploader";
import {
  BuildingAdmissionPlanner,
  type BuildingRenderSink
} from "../../src/world/buildings/BuildingAdmissionPlanner";
import type {
  BuildingTier,
  BuiltBuildingChunk
} from "../../src/world/buildings/BuildingWorldProtocol";
import type { BuildingGraphTile, SemanticBuilding } from "../../src/world/buildings";
import { readUrbanConfig } from "../../src/world/urban/UrbanConfig";
import type { UrbanConfig } from "../../src/world/urban/UrbanTypes";
import { flatGround } from "../../src/world/elevation/GroundSource";
import { effectiveUrbanTelemetry } from "../../src/cesium/SemanticCivilizationSystem";

const NULL_SINK: BuildingRenderSink = {
  loadChunk: () => undefined,
  unloadChunk: () => undefined,
  setObstruction: () => undefined
};

function planner(urbanConfig: UrbanConfig = readUrbanConfig()): BuildingAdmissionPlanner {
  return new BuildingAdmissionPlanner(NULL_SINK, flatGround(10), { urbanConfig });
}

function builtChunk(id: string, tier: BuildingTier, buildMs = 0): BuiltBuildingChunk {
  return {
    id,
    tier,
    longitudeDegrees: -74,
    latitudeDegrees: 40.7,
    originHeightMeters: 10,
    generatedMassing: tier === "massing",
    irregular: false,
    glb: new ArrayBuffer(16),
    metrics: { vertices: 24, triangles: 12, instances: 1, glbBytes: 16 },
    buildMs
  };
}

function semanticBuilding(id: string, roofShape: "flat" | "gabled"): SemanticBuilding {
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: -74, latitude: 40.7 },
            { longitude: -73.9998, latitude: 40.7 },
            { longitude: -73.9998, latitude: 40.7002 },
            { longitude: -74, latitude: 40.7002 },
            { longitude: -74, latitude: 40.7 }
          ]
        }
      ]
    },
    sources: [{ dataset: "OpenStreetMap", recordId: id }],
    archetype: "residential",
    heightMeters: 24,
    roof: { shape: roofShape },
    semanticConfidence: 1
  };
}

function testViewer() {
  const postRenderListeners: Array<() => void> = [];
  const primitives = {
    add: vi.fn((model: unknown) => model),
    remove: vi.fn(() => true)
  };
  const viewer = {
    scene: {
      primitives,
      postRender: {
        addEventListener: (listener: () => void) => {
          postRenderListeners.push(listener);
          return vi.fn();
        }
      }
    }
  } as unknown as Viewer;
  return { viewer, postRenderListeners, primitives };
}

function fakeModel() {
  return {
    isDestroyed: () => false,
    destroy: vi.fn(),
    show: true,
    distanceDisplayCondition: undefined
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("procedural building lifecycle telemetry", () => {
  it("tracks tile admissions, unchanged refreshes, and removals", () => {
    const renderer = planner();
    const emptyTile = { buildings: [], parts: [] };

    renderer.activateTile("empty", emptyTile, false);
    renderer.activateTile("empty", emptyTile, false);

    const admitted = renderer.lifecycleTelemetry;
    expect(admitted).toMatchObject({
      admissionAttempts: 2,
      admissions: 1,
      unchangedAdmissions: 1,
      removalAttempts: 1,
      removals: 0,
      admission: { count: 2 },
      removal: { count: 1 },
      tierChanges: {
        massing: { admissions: 0, removals: 0 },
        structural: { admissions: 0, removals: 0 },
        full: { admissions: 0, removals: 0 }
      }
    });

    admitted.admissions = 99;
    expect(renderer.lifecycleTelemetry.admissions).toBe(1);
    renderer.deactivateTile("empty");
    expect(renderer.lifecycleTelemetry).toMatchObject({
      removalAttempts: 2,
      removals: 1,
      removal: { count: 2 }
    });
  });

  it("maintains a detached constant-time snapshot of current representations", () => {
    const renderer = planner();
    const representedTile: BuildingGraphTile = {
      buildings: [semanticBuilding("simple", "flat"), semanticBuilding("irregular", "gabled")],
      parts: []
    };

    renderer.activateTile("represented", representedTile, false);
    renderer.activateTile("empty", { buildings: [], parts: [] }, false);

    const current = renderer.lifecycleTelemetry.current;
    expect(current).toEqual({
      activeTiles: 2,
      activeBuildings: 2,
      massing: { chunks: 1, buildings: 2 },
      structural: { chunks: 1, buildings: 2 },
      full: { chunks: 2, buildings: 2 }
    });

    current.activeTiles = 99;
    current.full.chunks = 99;
    expect(renderer.lifecycleTelemetry.current).toMatchObject({
      activeTiles: 2,
      full: { chunks: 2 }
    });

    renderer.deactivateTile("represented");
    expect(renderer.lifecycleTelemetry.current).toEqual({
      activeTiles: 1,
      activeBuildings: 0,
      massing: { chunks: 0, buildings: 0 },
      structural: { chunks: 0, buildings: 0 },
      full: { chunks: 0, buildings: 0 }
    });

    renderer.clearAll();
    expect(renderer.lifecycleTelemetry.current.activeTiles).toBe(0);
  });

  it("keeps all c2-capable U1 modes parent-only while legacy rendering is unchanged", () => {
    const parent = semanticBuilding("parent", "flat");
    parent.urban = { descriptorVersion: 1 } as never;
    parent.parts = [
      {
        id: "part-a",
        buildingId: parent.id,
        footprint: parent.footprint,
        sources: parent.sources
      },
      {
        id: "part-b",
        buildingId: parent.id,
        footprint: parent.footprint,
        sources: parent.sources
      }
    ];
    const legacyTile: BuildingGraphTile = { buildings: [parent], parts: [] };
    const compiledTile: BuildingGraphTile = {
      buildings: [parent],
      parts: [],
      compiledUrban: { compilerVersion: "u1", mode: "compiled-basic" }
    };
    const legacy = planner(readUrbanConfig({ VITE_URBAN_MODE: "legacy" }));
    const compiledPlanners = (["compiled-basic", "archetypes", "full"] as const).map((mode) =>
      planner(readUrbanConfig({ VITE_URBAN_MODE: mode }))
    );

    legacy.activateTile("legacy", legacyTile, false);
    for (const compiled of compiledPlanners) compiled.activateTile("compiled", compiledTile, false);

    expect(legacy.stats.buildings).toBe(2);
    expect(compiledPlanners.map((compiled) => compiled.stats.buildings)).toEqual([1, 1, 1]);
    expect(effectiveUrbanTelemetry("compiled-basic", compiledPlanners[0].stats)).toEqual({
      urbanMode: "compiled-basic",
      compiledUrbanDescriptors: 1,
      landmarkBuildings: 0,
      urbanArchetypeBuckets: 1
    });
    expect(parent.parts).toHaveLength(2);
  });

  it("uploads delivered chunks on postRender, replaces redeliveries and tracks unloads", async () => {
    vi.spyOn(Model, "fromGltfAsync").mockImplementation(
      async () => fakeModel() as unknown as Model
    );
    const { viewer, postRenderListeners, primitives } = testViewer();
    const uploader = new BuildingChunkUploader(viewer, 4);

    uploader.deliver(builtChunk("tile:massing", "massing"));
    expect(uploader.queueDepth).toEqual({
      pendingChunks: 1,
      workerQueue: 0,
      gpuUploadQueue: 1,
      uploadsInFlight: 0
    });
    postRenderListeners[0]?.();
    await vi.waitFor(() => expect(uploader.lifecycleTelemetry.upload.completions).toBe(1));
    const loaded = uploader.lifecycleTelemetry;
    expect(loaded).toMatchObject({
      loadRequests: 1,
      unloads: 0,
      uploadsInFlight: 0,
      tiers: { massing: { loadRequests: 1, loads: 1, unloads: 0 } },
      upload: { requests: 1, completions: 1, failures: 0 }
    });
    expect(uploader.queueDepth).toEqual({
      pendingChunks: 0,
      workerQueue: 0,
      gpuUploadQueue: 0,
      uploadsInFlight: 0
    });

    // A newer delivery of the same id replaces the resident model.
    uploader.deliver(builtChunk("tile:massing", "massing"));
    postRenderListeners[0]?.();
    await vi.waitFor(() => expect(uploader.lifecycleTelemetry.upload.completions).toBe(2));
    expect(primitives.add).toHaveBeenCalledTimes(2);
    expect(primitives.remove).toHaveBeenCalledTimes(1);
    expect(uploader.stats.residentChunks).toBe(1);

    // Returned telemetry is a detached snapshot.
    loaded.tiers.massing.loads = 99;
    expect(uploader.lifecycleTelemetry.tiers.massing.loads).toBe(2);

    uploader.unloadChunk("tile:massing");
    expect(uploader.lifecycleTelemetry).toMatchObject({
      unloads: 1,
      tiers: { massing: { unloads: 1 } },
      unload: { count: 1 }
    });
    expect(primitives.remove).toHaveBeenCalledTimes(2);
    uploader.destroy();
  });

  it("drops a delivered chunk that is unloaded before its upload starts", async () => {
    const fromGltf = vi
      .spyOn(Model, "fromGltfAsync")
      .mockImplementation(async () => fakeModel() as unknown as Model);
    const { viewer, postRenderListeners } = testViewer();
    const uploader = new BuildingChunkUploader(viewer, 4);
    uploader.deliver(builtChunk("tile:structural", "structural"));
    uploader.unloadChunk("tile:structural");
    postRenderListeners[0]?.();
    await Promise.resolve();
    expect(fromGltf).not.toHaveBeenCalled();
    expect(uploader.lifecycleTelemetry.staleResults).toBe(1);
    uploader.destroy();
  });

  it("uploads city-existence massing before structural and full detail", async () => {
    const order: string[] = [];
    vi.spyOn(Model, "fromGltfAsync").mockImplementation(async (options) => {
      order.push(String((options as unknown as { gltf: Uint8Array }).gltf.byteLength));
      return fakeModel() as unknown as Model;
    });
    const { viewer, postRenderListeners } = testViewer();
    const uploader = new BuildingChunkUploader(viewer, 8);
    const sized = (id: string, tier: BuildingTier, bytes: number): BuiltBuildingChunk => ({
      ...builtChunk(id, tier),
      glb: new ArrayBuffer(bytes)
    });
    uploader.deliver(sized("a:full:simple", "full", 3));
    uploader.deliver(sized("a:structural", "structural", 2));
    uploader.deliver(sized("a:massing", "massing", 1));
    for (let frame = 0; frame < 3; frame += 1) postRenderListeners[0]?.();
    await vi.waitFor(() => expect(order).toHaveLength(3));
    expect(order).toEqual(["1", "2", "3"]);
    uploader.destroy();
  });

  it("tracks worker build time and upload-queue wait time separately", async () => {
    vi.spyOn(Model, "fromGltfAsync").mockImplementation(
      async () => fakeModel() as unknown as Model
    );
    const { viewer, postRenderListeners } = testViewer();
    const uploader = new BuildingChunkUploader(viewer, 4);

    uploader.deliver(builtChunk("tile:structural", "structural", 7));
    expect(uploader.queueDepth.gpuUploadQueue).toBe(1);
    postRenderListeners[0]?.();
    await vi.waitFor(() => expect(uploader.lifecycleTelemetry.upload.completions).toBe(1));

    const telemetry = uploader.lifecycleTelemetry;
    expect(telemetry.worker).toMatchObject({ requests: 1, completions: 1, failures: 0 });
    expect(telemetry.worker.totalMs).toBe(7);
    expect(telemetry.uploadWait).toMatchObject({ requests: 1, completions: 1, failures: 0 });
    expect(telemetry.upload).toMatchObject({ requests: 1, completions: 1, failures: 0 });
    expect(telemetry.uploadWait.totalMs).toBeGreaterThanOrEqual(0);
    expect(telemetry.tiers.structural.loads).toBe(1);
    uploader.destroy();
  });
});
