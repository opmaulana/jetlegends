import { afterEach, describe, expect, it, vi } from "vitest";
import { Model, type Viewer } from "cesium";
import { BuildingChunkManager } from "../../src/cesium/buildings/BuildingChunkManager";
import { ProceduralBuildingRenderer } from "../../src/cesium/buildings/ProceduralBuildingRenderer";
import type {
  BuildingChunkDescriptor,
  BuildingChunkWorkerRequest,
  BuildingChunkWorkerResponse
} from "../../src/cesium/buildings/BuildingTypes";
import type { BuildingGraphTile, SemanticBuilding } from "../../src/world/buildings";
import { readUrbanConfig } from "../../src/world/urban/UrbanConfig";
import { flatGround } from "../../src/world/elevation/GroundSource";
import { effectiveUrbanTelemetry } from "../../src/cesium/SemanticCivilizationSystem";

class TestWorker {
  onmessage: ((event: MessageEvent<BuildingChunkWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;

  postMessage(request: BuildingChunkWorkerRequest): void {
    queueMicrotask(() => {
      this.onmessage?.({
        data: {
          requestId: request.requestId,
          chunkId: request.chunkId,
          glb: new ArrayBuffer(16),
          metrics: {
            vertices: request.buildings.length * 24,
            triangles: request.buildings.length * 12,
            instances: request.buildings.length,
            glbBytes: 16
          }
        }
      } as MessageEvent<BuildingChunkWorkerResponse>);
    });
  }

  terminate(): void {}
}

function descriptor(
  id: string,
  representationTier: NonNullable<BuildingChunkDescriptor["representationTier"]>
): BuildingChunkDescriptor {
  return {
    id,
    longitudeDegrees: -74,
    latitudeDegrees: 40.7,
    originHeightMeters: 10,
    buildings: [
      {
        eastMeters: 0,
        northMeters: 0,
        baseHeightMeters: 0,
        widthMeters: 20,
        depthMeters: 12,
        heightMeters: 40,
        headingRadians: 0
      }
    ],
    representationTier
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
      globe: { getHeight: vi.fn(() => 10) },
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("procedural building lifecycle telemetry", () => {
  it("tracks tile admissions, unchanged refreshes, and removals", () => {
    vi.stubGlobal("Worker", TestWorker);
    vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
    const { viewer } = testViewer();
    const renderer = new ProceduralBuildingRenderer(viewer, flatGround(10));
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
    renderer.destroy();
  });

  it("maintains a detached constant-time snapshot of current representations", () => {
    vi.stubGlobal("Worker", TestWorker);
    vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
    vi.spyOn(BuildingChunkManager.prototype, "loadChunk").mockResolvedValue(undefined);
    const { viewer } = testViewer();
    const renderer = new ProceduralBuildingRenderer(viewer, flatGround(10));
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

    renderer.destroy();
    expect(renderer.lifecycleTelemetry.current.activeTiles).toBe(0);
  });

  it("keeps all c2-capable U1 modes parent-only while legacy rendering is unchanged", () => {
    vi.stubGlobal("Worker", TestWorker);
    vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
    vi.spyOn(BuildingChunkManager.prototype, "loadChunk").mockResolvedValue(undefined);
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
    const legacy = new ProceduralBuildingRenderer(
      testViewer().viewer,
      flatGround(10),
      readUrbanConfig({ VITE_URBAN_MODE: "legacy" })
    );
    const compiledRenderers = (["compiled-basic", "archetypes", "full"] as const).map(
      (mode) =>
        new ProceduralBuildingRenderer(
          testViewer().viewer,
          flatGround(10),
          readUrbanConfig({ VITE_URBAN_MODE: mode })
        )
    );

    legacy.activateTile("legacy", legacyTile, false);
    for (const renderer of compiledRenderers)
      renderer.activateTile("compiled", compiledTile, false);

    expect(legacy.stats.buildings).toBe(2);
    expect(compiledRenderers.map((renderer) => renderer.stats.buildings)).toEqual([1, 1, 1]);
    expect(effectiveUrbanTelemetry("compiled-basic", compiledRenderers[0].stats)).toEqual({
      urbanMode: "compiled-basic",
      compiledUrbanDescriptors: 1,
      landmarkBuildings: 0,
      urbanArchetypeBuckets: 1
    });
    expect(parent.parts).toHaveLength(2);
    legacy.destroy();
    for (const renderer of compiledRenderers) renderer.destroy();
  });

  it("tracks massing generation, uploads, resident hits, and unloads", async () => {
    vi.stubGlobal("Worker", TestWorker);
    const fakeModel = { isDestroyed: () => false, destroy: vi.fn() };
    vi.spyOn(Model, "fromGltfAsync").mockResolvedValue(fakeModel as unknown as Model);
    const { viewer, primitives } = testViewer();
    const manager = new BuildingChunkManager(viewer, 4, 1);

    await manager.loadChunk(descriptor("tile:massing", "massing"));
    const loaded = manager.lifecycleTelemetry;
    expect(loaded).toMatchObject({
      loadRequests: 1,
      residentHits: 0,
      unloads: 0,
      uploadsInFlight: 0,
      tiers: { massing: { loadRequests: 1, residentHits: 0, loads: 1, unloads: 0 } },
      massingGeneration: { count: 1 },
      upload: { requests: 1, completions: 1, failures: 0 }
    });
    expect(loaded.massingGeneration.totalMs).toBeGreaterThanOrEqual(0);
    expect(loaded.upload.totalMs).toBeGreaterThanOrEqual(0);
    expect(manager.queueDepth).toEqual({
      pendingChunks: 0,
      workerQueue: 0,
      gpuUploadQueue: 0,
      uploadsInFlight: 0
    });

    await manager.loadChunk(descriptor("tile:massing", "massing"));
    expect(manager.lifecycleTelemetry.residentHits).toBe(1);
    expect(manager.lifecycleTelemetry.tiers.massing.residentHits).toBe(1);

    // Returned telemetry is a detached snapshot.
    loaded.tiers.massing.loads = 99;
    expect(manager.lifecycleTelemetry.tiers.massing.loads).toBe(1);

    manager.unloadChunk("tile:massing");
    expect(manager.lifecycleTelemetry).toMatchObject({
      unloads: 1,
      tiers: { massing: { unloads: 1 } },
      unload: { count: 1 }
    });
    expect(primitives.add).toHaveBeenCalledTimes(1);
    expect(primitives.remove).toHaveBeenCalledTimes(1);
    manager.destroy();
  });

  it("tracks worker wall time and upload-queue wait time separately", async () => {
    vi.stubGlobal("Worker", TestWorker);
    const fakeModel = { isDestroyed: () => false, destroy: vi.fn() };
    vi.spyOn(Model, "fromGltfAsync").mockResolvedValue(fakeModel as unknown as Model);
    const { viewer, postRenderListeners } = testViewer();
    const manager = new BuildingChunkManager(viewer, 4, 1);

    const loading = manager.loadChunk(descriptor("tile:structural", "structural"));
    await vi.waitFor(() => expect(manager.queueDepth.gpuUploadQueue).toBe(1));
    postRenderListeners[0]?.();
    await loading;

    const telemetry = manager.lifecycleTelemetry;
    expect(telemetry.worker).toMatchObject({ requests: 1, completions: 1, failures: 0 });
    expect(telemetry.uploadWait).toMatchObject({ requests: 1, completions: 1, failures: 0 });
    expect(telemetry.upload).toMatchObject({ requests: 1, completions: 1, failures: 0 });
    expect(telemetry.worker.totalMs).toBeGreaterThanOrEqual(0);
    expect(telemetry.uploadWait.totalMs).toBeGreaterThanOrEqual(0);
    expect(telemetry.tiers.structural.loads).toBe(1);
    manager.destroy();
  });
});
