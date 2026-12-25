/**
 * The render thread's side of the building world.
 *
 * Sends inputs to the building-world worker and turns what comes back into
 * GPU state: chunk GLBs into models (paced by `BuildingChunkUploader`),
 * obstruction lights into one GPU primitive. It also answers the worker's
 * requests for terrain, which only this thread's elevation service can give,
 * and mirrors premium OSM coverage to it.
 *
 * Per frame this costs one small postMessage and whatever uploads the
 * uploader starts; nothing here walks buildings.
 */
import type { Viewer } from "cesium";
import type { TerrainElevationService } from "../elevation/TerrainElevationService";
import { ObstructionLightField } from "../lights/ObstructionLightField";
import { BuildingChunkUploader } from "./BuildingChunkUploader";
import type { OsmBuildingCoverageIndex } from "./OsmBuildingCoverageIndex";
import type {
  BuildingLayerState,
  BuildingPipelineConfig,
  BuildingPipelineFrame
} from "../../world/buildings/BuildingPipeline";
import {
  createLifecycleTelemetry,
  type ProceduralBuildingLifecycleTelemetry
} from "../../world/buildings/BuildingAdmissionPlanner";
import { BuildingWorldHost } from "../../world/buildings/BuildingWorldHost";
import {
  BUILDING_WORLD_STORAGE_KEYS,
  type BuildingWorldBatch,
  type BuildingWorldCommand,
  type BuildingWorldEvent,
  type BuildingWorldTelemetry
} from "../../world/buildings/BuildingWorldProtocol";
import type { UrbanConfig } from "../../world/urban/UrbanTypes";

export interface BuildingWorldTransport {
  post(command: BuildingWorldCommand, transfer?: Transferable[]): void;
  onBatch(listener: (batch: BuildingWorldBatch) => void): void;
  destroy(): void;
}

/** The production transport: one dedicated module worker. */
export class WorkerBuildingWorldTransport implements BuildingWorldTransport {
  private readonly worker = new Worker(
    new URL("../../world/buildings/buildingWorld.worker.ts", import.meta.url),
    { type: "module" }
  );

  constructor() {
    this.worker.onerror = (event) => console.error("Building world worker failed", event.message);
  }

  post(command: BuildingWorldCommand, transfer: Transferable[] = []): void {
    this.worker.postMessage(command, transfer);
  }

  onBatch(listener: (batch: BuildingWorldBatch) => void): void {
    this.worker.onmessage = (event: MessageEvent<BuildingWorldBatch>) => listener(event.data);
  }

  destroy(): void {
    this.worker.terminate();
  }
}

/**
 * The same contract on the calling thread, for tests and Worker-less hosts.
 * Delivery is asynchronous and commands are copied, as postMessage would.
 */
export class InlineBuildingWorldTransport implements BuildingWorldTransport {
  readonly host: BuildingWorldHost;
  private listener?: (batch: BuildingWorldBatch) => void;
  private destroyed = false;

  constructor(fetchImpl?: typeof fetch, now?: () => number) {
    this.host = new BuildingWorldHost(
      (batch) =>
        queueMicrotask(() => {
          if (!this.destroyed) this.listener?.(batch);
        }),
      now,
      fetchImpl
    );
  }

  post(command: BuildingWorldCommand): void {
    const copy = structuredClone(command);
    queueMicrotask(() => {
      if (!this.destroyed) this.host.handle(copy);
    });
  }

  onBatch(listener: (batch: BuildingWorldBatch) => void): void {
    this.listener = listener;
  }

  destroy(): void {
    this.host.handle({ type: "destroy" });
    this.destroyed = true;
  }
}

export interface ProceduralBuildingStats {
  urbanMode: UrbanConfig["mode"];
  compiledUrbanDescriptors: number;
  landmarkBuildings: number;
  urbanArchetypeBuckets: number;
  tiles: number;
  buildings: number;
  simpleInstances: number;
  irregularBuildings: number;
  generatedBuildings: number;
  blueprintBuildings: number;
  massingInstances: number;
  structuralBuildings: number;
  fullBuildings: number;
  drawBatches: number;
  residentChunks: number;
  pendingChunks: number;
  workerQueue: number;
  gpuUploadQueue: number;
  vertices: number;
  triangles: number;
  glbBytes: number;
  obstructionLights: number;
  workerMaxMs: number;
  uploadMaxMs: number;
  transferredBytes: number;
  uploadsInFlight: number;
}

/** The worker is never asked for more than one tick at a time; a lost tick re-arms after this. */
const TICK_TIMEOUT_MS = 2_000;
const MINIMUM_TICK_INTERVAL_MS = 16;

function readStorageSnapshot(): Record<string, string | null> {
  const snapshot: Record<string, string | null> = {};
  for (const key of BUILDING_WORLD_STORAGE_KEYS) {
    try {
      snapshot[key] = globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      snapshot[key] = null;
    }
  }
  return snapshot;
}

export class BuildingWorldClient {
  readonly uploader: BuildingChunkUploader;
  readonly obstruction = new ObstructionLightField();
  private readonly detachElevation: () => void;
  private telemetryValue?: BuildingWorldTelemetry;
  private layers?: BuildingLayerState;
  private nextTick = 1;
  private tickInFlight?: { tick: number; sentAtMs: number };
  private lastTickSentMs = Number.NEGATIVE_INFINITY;
  private lastTickMs = 0;
  private maxTickMs = 0;
  private errors = 0;
  private destroyed = false;

  constructor(
    private readonly viewer: Viewer,
    private readonly elevation: TerrainElevationService,
    config: BuildingPipelineConfig,
    private readonly transport: BuildingWorldTransport = typeof Worker === "undefined"
      ? new InlineBuildingWorldTransport()
      : new WorkerBuildingWorldTransport(),
    osmCoverage?: OsmBuildingCoverageIndex
  ) {
    this.uploader = new BuildingChunkUploader(viewer);
    viewer.scene.primitives.add(this.obstruction);
    transport.onBatch((batch) => this.receive(batch));
    transport.post({ type: "configure", config, storage: readStorageSnapshot() });
    this.detachElevation = elevation.addMirror({
      put: (grids) => this.transport.post({ type: "elevation:put", grids }),
      drop: (tiles) => this.transport.post({ type: "elevation:drop", tiles })
    });
    if (osmCoverage) {
      const present = osmCoverage.presentIds;
      if (present.length > 0)
        transport.post({ type: "osm", delta: { added: present, removed: [] } });
      osmCoverage.onDelta = (delta) => this.transport.post({ type: "osm", delta });
    }
  }

  /**
   * Hand the worker this frame's inputs, unless it is still busy with the
   * last ones: a tick is never queued behind another, so the worker always
   * acts on the newest residency.
   */
  update(frame: Omit<BuildingPipelineFrame, "uploadBacklog">, budgetMs = 12): void {
    if (this.destroyed) return;
    const nowMs = performance.now();
    if (this.tickInFlight && nowMs - this.tickInFlight.sentAtMs < TICK_TIMEOUT_MS) return;
    if (nowMs - this.lastTickSentMs < MINIMUM_TICK_INTERVAL_MS) return;
    const tick = this.nextTick++;
    this.tickInFlight = { tick, sentAtMs: nowMs };
    this.lastTickSentMs = nowMs;
    this.transport.post({
      type: "frame",
      tick,
      budgetMs,
      frame: { ...frame, uploadBacklog: this.uploader.queueDepth.gpuUploadQueue }
    });
  }

  setLayers(layers: BuildingLayerState): void {
    const previous = this.layers;
    if (
      previous &&
      (Object.keys(layers) as (keyof BuildingLayerState)[]).every(
        (key) => previous[key] === layers[key]
      )
    )
      return;
    this.layers = { ...layers };
    this.transport.post({ type: "layers", layers: this.layers });
  }

  freeze(frozen: boolean): void {
    this.transport.post({ type: "freeze", frozen });
  }

  setVisibility(simple: boolean, irregular: boolean, obstruction = simple): void {
    this.uploader.setVisibility(simple, irregular);
    this.obstruction.show = obstruction;
  }

  setObstructionNight(simulationSeconds: number, nightFactor: number, radiusMeters: number): void {
    this.obstruction.timeSeconds = simulationSeconds;
    this.obstruction.nightFactor = Math.min(1, Math.max(0, nightFactor));
    this.obstruction.maxDistanceMeters = Math.max(1_000, radiusMeters);
  }

  /** Latest snapshot from the worker (at most half a second old). */
  get telemetry(): BuildingWorldTelemetry | undefined {
    return this.telemetryValue;
  }

  get workerTick(): { lastMs: number; maxMs: number; errors: number } {
    return { lastMs: this.lastTickMs, maxMs: this.maxTickMs, errors: this.errors };
  }

  /** Admissions parked in the worker waiting for terrain. */
  get deferredAdmissions(): number {
    return this.telemetryValue?.pipeline.deferredAdmissions ?? 0;
  }

  get lifecycleTelemetry(): ProceduralBuildingLifecycleTelemetry {
    return this.telemetryValue?.pipeline.plannerLifecycle ?? createLifecycleTelemetry();
  }

  get stats(): ProceduralBuildingStats {
    const planner = this.telemetryValue?.pipeline.planner;
    const chunks = this.uploader.stats;
    return {
      urbanMode: planner?.urbanMode ?? "legacy",
      compiledUrbanDescriptors: planner?.compiledUrbanDescriptors ?? 0,
      landmarkBuildings: planner?.landmarkBuildings ?? 0,
      urbanArchetypeBuckets: planner?.urbanArchetypeBuckets ?? 0,
      tiles: planner?.tiles ?? 0,
      buildings: planner?.buildings ?? 0,
      simpleInstances: planner?.simpleInstances ?? 0,
      irregularBuildings: planner?.irregularBuildings ?? 0,
      generatedBuildings: planner?.generatedBuildings ?? 0,
      blueprintBuildings: planner?.blueprintBuildings ?? 0,
      massingInstances: planner?.massingInstances ?? 0,
      structuralBuildings: planner?.structuralBuildings ?? 0,
      fullBuildings: planner?.fullBuildings ?? 0,
      drawBatches: planner?.drawBatches ?? 0,
      residentChunks: chunks.residentChunks,
      pendingChunks: chunks.pendingChunks,
      workerQueue: chunks.workerQueue,
      gpuUploadQueue: chunks.gpuUploadQueue,
      vertices: chunks.vertices,
      triangles: chunks.triangles,
      glbBytes: chunks.glbBytes,
      obstructionLights: this.obstruction.stats.lights,
      workerMaxMs: chunks.workerMaxMs,
      uploadMaxMs: chunks.uploadMaxMs,
      transferredBytes: chunks.transferredBytes,
      uploadsInFlight: chunks.uploadsInFlight
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.detachElevation();
    this.transport.destroy();
    this.uploader.destroy();
    if (!this.viewer.isDestroyed()) this.viewer.scene.primitives.remove(this.obstruction);
    else this.obstruction.destroy();
  }

  private receive(batch: BuildingWorldBatch): void {
    if (this.destroyed) return;
    for (const event of batch.events) this.dispatch(event);
  }

  private dispatch(event: BuildingWorldEvent): void {
    switch (event.type) {
      case "chunk":
        this.uploader.deliver(event.chunk);
        return;
      case "unload":
        this.uploader.unloadChunk(event.id);
        return;
      case "obstruction":
        this.obstruction.set(event.key, event.lights);
        return;
      case "ground:ensure": {
        const tiles = event.tiles;
        void this.elevation.ensureTiles(tiles).then(() => {
          if (this.destroyed) return;
          // Grids before the settle notice: messages to one worker stay in order.
          this.elevation.flushBroadcast();
          this.transport.post({ type: "ground:settled", tiles });
        });
        return;
      }
      case "telemetry":
        this.telemetryValue = event.telemetry;
        return;
      case "tick":
        if (this.tickInFlight?.tick === event.tick) this.tickInFlight = undefined;
        this.lastTickMs = event.tickMs;
        this.maxTickMs = Math.max(this.maxTickMs, event.tickMs);
        return;
      case "error":
        this.errors += 1;
        if (this.errors <= 5) console.error("Building world:", event.message);
        return;
    }
  }
}
