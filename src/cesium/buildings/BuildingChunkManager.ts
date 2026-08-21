import {
  Axis,
  Cartesian3,
  DistanceDisplayCondition,
  Model,
  ShadowMode,
  Transforms,
  type CustomShader,
  type Viewer
} from "cesium";
import { createBuildingFacadeShader } from "./BuildingFacadeShader";
import { createBuildingMassingShader } from "./BuildingMassingShader";
import { createIrregularBuildingFacadeShader } from "./IrregularBuildingFacadeShader";
import { buildBuildingChunkGlb } from "./buildBuildingChunkGlb";
import { getWorldPerfIsolationAtBoot } from "../../game/WorldPerfBenchmarkConfig";
import type {
  BuildingChunkDescriptor,
  BuildingChunkMetrics,
  BuildingChunkWorkerRequest,
  BuildingChunkWorkerResponse
} from "./BuildingTypes";

function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

interface PendingRequest {
  resolve: (generated: GeneratedChunk) => void;
  reject: (error: Error) => void;
  startedAt: number;
}

type BuildingRepresentationTier = NonNullable<BuildingChunkDescriptor["representationTier"]>;

interface LoadedChunk {
  descriptor: BuildingChunkDescriptor;
  model: Model;
  lastTouched: number;
  metrics: BuildingChunkMetrics;
}

interface GeneratedChunk {
  glb: ArrayBuffer;
  metrics: BuildingChunkMetrics;
}

export interface BuildingChunkManagerStats {
  residentChunks: number;
  pendingChunks: number;
  workerQueue: number;
  gpuUploadQueue: number;
  vertices: number;
  triangles: number;
  glbBytes: number;
  workerLastMs: number;
  workerMaxMs: number;
  uploadLastMs: number;
  uploadMaxMs: number;
  transferredBytes: number;
  uploadsInFlight: number;
}

export interface BuildingChunkQueueDepth {
  pendingChunks: number;
  workerQueue: number;
  gpuUploadQueue: number;
  uploadsInFlight: number;
}

export interface BuildingChunkTimingTelemetry {
  count: number;
  lastMs: number;
  totalMs: number;
  maxMs: number;
}

export interface BuildingChunkTierLifecycleTelemetry {
  loadRequests: number;
  residentHits: number;
  loads: number;
  unloads: number;
}

export interface BuildingChunkWorkTelemetry {
  requests: number;
  completions: number;
  failures: number;
  lastMs: number;
  totalMs: number;
  maxMs: number;
}

/** Constant-time cumulative lifecycle attribution for procedural building chunks. */
export interface BuildingChunkLifecycleTelemetry {
  loadRequests: number;
  residentHits: number;
  emptyRequests: number;
  staleResults: number;
  unloads: number;
  lruEvictions: number;
  uploadsInFlight: number;
  tiers: Record<BuildingRepresentationTier, BuildingChunkTierLifecycleTelemetry>;
  massingGeneration: BuildingChunkTimingTelemetry;
  worker: BuildingChunkWorkTelemetry;
  uploadWait: BuildingChunkWorkTelemetry;
  upload: BuildingChunkWorkTelemetry;
  unload: BuildingChunkTimingTelemetry;
}

interface UploadWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

function createTimingTelemetry(): BuildingChunkTimingTelemetry {
  return { count: 0, lastMs: 0, totalMs: 0, maxMs: 0 };
}

function createWorkTelemetry(): BuildingChunkWorkTelemetry {
  return { requests: 0, completions: 0, failures: 0, lastMs: 0, totalMs: 0, maxMs: 0 };
}

function createTierTelemetry(): BuildingChunkTierLifecycleTelemetry {
  return { loadRequests: 0, residentHits: 0, loads: 0, unloads: 0 };
}

/**
 * Streams one draw-call model per city chunk. Geometry creation stays in a
 * worker. The massing tier is the deliberate exception: its tiny shared-cube
 * instancing GLB is generated immediately so city existence never waits behind
 * structural/facade work. The main thread attaches every model at a local ENU
 * anchor.
 */
export class BuildingChunkManager {
  private readonly shader: CustomShader;
  private readonly massingShader: CustomShader;
  private readonly irregularShader: CustomShader;
  private readonly workers: Worker[];
  private readonly loaded = new Map<string, LoadedChunk>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly generations = new Map<string, number>();
  private readonly uploadWaiters: UploadWaiter[] = [];
  private readonly removeUploadPump: () => void;
  private nextRequestId = 1;
  private nextWorker = 0;
  private uploadsPerFrame = 1;
  private uploadFrameCounter = 0;
  private detailBudget = 1;
  private generatedMassingRadius = 160_000;
  private structuralRadius = 48_000;
  private fullGeometryRadius = 8_000;
  private forcedTier?: BuildingChunkDescriptor["representationTier"];
  private destroyed = false;
  private workerLastMs = 0;
  private workerMaxMs = 0;
  private uploadLastMs = 0;
  private uploadMaxMs = 0;
  private transferredBytes = 0;
  private uploadsInFlight = 0;
  private readonly lifecycle: BuildingChunkLifecycleTelemetry = {
    loadRequests: 0,
    residentHits: 0,
    emptyRequests: 0,
    staleResults: 0,
    unloads: 0,
    lruEvictions: 0,
    uploadsInFlight: 0,
    tiers: {
      massing: createTierTelemetry(),
      structural: createTierTelemetry(),
      full: createTierTelemetry()
    },
    massingGeneration: createTimingTelemetry(),
    worker: createWorkTelemetry(),
    uploadWait: createWorkTelemetry(),
    upload: createWorkTelemetry(),
    unload: createTimingTelemetry()
  };
  private simpleVisible = true;
  private irregularVisible = true;
  private tierVisibility = { massing: true, structural: true, full: true };

  constructor(
    private readonly viewer: Viewer,
    private readonly maximumLoadedChunks = 96,
    workerCount = Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 4) - 2))
  ) {
    this.shader = createBuildingFacadeShader();
    this.massingShader = createBuildingMassingShader();
    this.irregularShader = createIrregularBuildingFacadeShader();
    const emissionEnabled = getWorldPerfIsolationAtBoot() !== "no-building-emission";
    const emissionValue = emissionEnabled ? 1 : 0;
    this.shader.setUniform("u_emissionEnabled", emissionValue);
    this.massingShader.setUniform("u_emissionEnabled", emissionValue);
    this.irregularShader.setUniform("u_emissionEnabled", emissionValue);
    // Starting no more than one GPU upload per rendered frame prevents a fast
    // network/worker burst from turning into a single long main-thread hitch.
    this.removeUploadPump = this.viewer.scene.postRender.addEventListener(() => {
      this.uploadFrameCounter += 1;
      if (this.uploadsPerFrame === 0) {
        if (this.uploadFrameCounter % 12 === 0) this.uploadWaiters.shift()?.resolve();
        return;
      }
      for (let index = 0; index < this.uploadsPerFrame; index += 1) {
        this.uploadWaiters.shift()?.resolve();
      }
    });
    this.workers = Array.from({ length: workerCount }, () => {
      const worker = new Worker(new URL("./buildingChunk.worker.ts", import.meta.url), {
        type: "module"
      });
      worker.onmessage = (event: MessageEvent<BuildingChunkWorkerResponse>) =>
        this.onWorkerResponse(event.data);
      worker.onerror = (event) => {
        console.error("Building chunk worker failed", event.message);
      };
      return worker;
    });
  }

  async loadChunk(descriptor: BuildingChunkDescriptor): Promise<Model | undefined> {
    const tier = this.representationTier(descriptor);
    this.lifecycle.loadRequests += 1;
    this.lifecycle.tiers[tier].loadRequests += 1;
    const existing = this.loaded.get(descriptor.id);
    if (existing) {
      this.lifecycle.residentHits += 1;
      this.lifecycle.tiers[tier].residentHits += 1;
      existing.lastTouched = performance.now();
      return existing.model;
    }
    if (descriptor.buildings.length === 0 && !descriptor.irregularBuildings?.length) {
      this.lifecycle.emptyRequests += 1;
      return undefined;
    }

    const generation = (this.generations.get(descriptor.id) ?? 0) + 1;
    this.generations.set(descriptor.id, generation);
    const immediateMassing = descriptor.representationTier === "massing";
    let generated: GeneratedChunk;
    if (immediateMassing) {
      const massingStarted = performance.now();
      try {
        generated = this.generateImmediateMassingChunk(descriptor);
      } finally {
        this.recordTiming(this.lifecycle.massingGeneration, massingStarted);
      }
    } else {
      generated = await this.generateChunk(descriptor);
    }
    if (this.destroyed || this.generations.get(descriptor.id) !== generation) {
      this.lifecycle.staleResults += 1;
      return undefined;
    }
    if (!immediateMassing) await this.acquireUploadSlot();
    if (this.destroyed || this.generations.get(descriptor.id) !== generation) {
      this.lifecycle.staleResults += 1;
      return undefined;
    }

    const uploadStarted = performance.now();
    this.uploadsInFlight += 1;
    this.lifecycle.uploadsInFlight = this.uploadsInFlight;
    this.lifecycle.upload.requests += 1;
    let model: Model | undefined;
    try {
      const objectUrl = URL.createObjectURL(
        new Blob([generated.glb], { type: "model/gltf-binary" })
      );
      const origin = Cartesian3.fromDegrees(
        descriptor.longitudeDegrees,
        descriptor.latitudeDegrees,
        descriptor.originHeightMeters
      );
      try {
        model = await Model.fromGltfAsync({
          url: objectUrl,
          modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
          upAxis: Axis.Z,
          forwardAxis: Axis.X,
          customShader:
            descriptor.representationTier === "massing"
              ? this.massingShader
              : descriptor.irregularBuildings?.length
                ? this.irregularShader
                : this.shader,
          allowPicking: false,
          asynchronous: true,
          incrementallyLoadTextures: false,
          releaseGltfJson: true,
          cull: true,
          backFaceCulling: true,
          // The mass tier is a distant/aggregate existence layer. Shadow lookup
          // over every proxy fragment costs more than the visual information it
          // can carry; structural/full and premium buildings retain shadows.
          shadows:
            descriptor.representationTier === "massing"
              ? ShadowMode.DISABLED
              : ShadowMode.RECEIVE_ONLY,
          enableVerticalExaggeration: false,
          distanceDisplayCondition: this.distanceDisplayCondition(descriptor)
        });
      } finally {
        URL.revokeObjectURL(objectUrl);
      }

      if (this.destroyed || this.generations.get(descriptor.id) !== generation) {
        this.lifecycle.staleResults += 1;
        if (!model.isDestroyed()) model.destroy();
        return undefined;
      }

      this.viewer.scene.primitives.add(model);
      this.loaded.set(descriptor.id, {
        descriptor,
        model,
        lastTouched: performance.now(),
        metrics: generated.metrics
      });
      this.lifecycle.tiers[tier].loads += 1;
      this.lifecycle.upload.completions += 1;
      this.evictLeastRecentlyUsed();
      return model;
    } catch (error) {
      this.lifecycle.upload.failures += 1;
      throw error;
    } finally {
      this.uploadsInFlight -= 1;
      this.lifecycle.uploadsInFlight = this.uploadsInFlight;
      this.recordWorkTiming(this.lifecycle.upload, uploadStarted);
      this.uploadLastMs = this.lifecycle.upload.lastMs;
      this.uploadMaxMs = this.lifecycle.upload.maxMs;
    }
  }

  setUploadBudget(uploadsPerFrame: number): void {
    this.uploadsPerFrame = Math.max(0, Math.min(4, Math.floor(uploadsPerFrame)));
  }

  setDetailBudget(detail: number): void {
    const next = Math.max(0.45, Math.min(1, detail));
    if (Math.abs(next - this.detailBudget) < 0.05) return;
    this.detailBudget = next;
    for (const chunk of this.loaded.values()) {
      chunk.model.distanceDisplayCondition = this.distanceDisplayCondition(chunk.descriptor);
    }
  }

  setGeneratedMassingRadius(radiusMeters: number): void {
    const next = Math.max(60_000, radiusMeters);
    if (Math.abs(next - this.generatedMassingRadius) < 5_000) return;
    this.generatedMassingRadius = next;
    for (const chunk of this.loaded.values()) {
      if (!chunk.descriptor.generatedMassing && chunk.descriptor.representationTier !== "massing")
        continue;
      chunk.model.distanceDisplayCondition = this.distanceDisplayCondition(chunk.descriptor);
    }
  }

  setRepresentationRadii(input: {
    massingRadius: number;
    structuralRadius: number;
    fullGeometryRadius: number;
  }): void {
    const massing = Math.max(60_000, input.massingRadius);
    const structural = Math.max(5_000, Math.min(massing, input.structuralRadius));
    const full = Math.max(1_000, Math.min(structural, input.fullGeometryRadius));
    if (
      Math.abs(massing - this.generatedMassingRadius) < 2_000 &&
      Math.abs(structural - this.structuralRadius) < 1_000 &&
      Math.abs(full - this.fullGeometryRadius) < 500
    )
      return;
    this.generatedMassingRadius = massing;
    this.structuralRadius = structural;
    this.fullGeometryRadius = full;
    for (const chunk of this.loaded.values()) {
      chunk.model.distanceDisplayCondition = this.distanceDisplayCondition(chunk.descriptor);
    }
  }

  touchChunk(chunkId: string): void {
    const chunk = this.loaded.get(chunkId);
    if (chunk) chunk.lastTouched = performance.now();
  }

  setVisibility(simple: boolean, irregular: boolean): void {
    if (simple === this.simpleVisible && irregular === this.irregularVisible) return;
    this.simpleVisible = simple;
    this.irregularVisible = irregular;
    for (const chunk of this.loaded.values()) {
      chunk.model.show = chunk.descriptor.irregularBuildings?.length ? irregular : simple;
    }
  }

  setTierVisibility(input: { massing: boolean; structural: boolean; full: boolean }): void {
    if (
      input.massing === this.tierVisibility.massing &&
      input.structural === this.tierVisibility.structural &&
      input.full === this.tierVisibility.full
    )
      return;
    this.tierVisibility = { ...input };
    const forced =
      input.massing && !input.structural && !input.full
        ? "massing"
        : input.structural && !input.massing && !input.full
          ? "structural"
          : input.full && !input.massing && !input.structural
            ? "full"
            : undefined;
    const rangeChanged = forced !== this.forcedTier;
    this.forcedTier = forced;
    for (const chunk of this.loaded.values()) {
      const tier = chunk.descriptor.representationTier;
      chunk.model.show =
        tier === "massing"
          ? input.massing
          : tier === "structural"
            ? input.structural
            : tier === "full"
              ? input.full
              : true;
      if (rangeChanged) {
        chunk.model.distanceDisplayCondition = this.distanceDisplayCondition(chunk.descriptor);
      }
    }
  }

  unloadChunk(chunkId: string): void {
    this.generations.set(chunkId, (this.generations.get(chunkId) ?? 0) + 1);
    const chunk = this.loaded.get(chunkId);
    if (!chunk) return;
    const started = performance.now();
    try {
      this.loaded.delete(chunkId);
      this.viewer.scene.primitives.remove(chunk.model);
      this.lifecycle.unloads += 1;
      this.lifecycle.tiers[this.representationTier(chunk.descriptor)].unloads += 1;
    } finally {
      this.recordTiming(this.lifecycle.unload, started);
    }
  }

  setNightFactor(factor: number): void {
    this.shader.setUniform("u_nightFactor", Math.min(1, Math.max(0, factor)));
    this.massingShader.setUniform("u_nightFactor", Math.min(1, Math.max(0, factor)));
    this.irregularShader.setUniform("u_nightFactor", Math.min(1, Math.max(0, factor)));
  }

  setNightState(state: {
    nightFactor: number;
    localTimeHours: number;
    buildingProxyWeight: number;
    buildingAggregateWeight: number;
    floorWeight: number;
    windowWeight: number;
    localLightInteractionWeight: number;
  }): void {
    // Both façade shaders read the identical ladder. Driving them from one
    // table keeps the regular and irregular geometry on the same rung — a
    // divergence here reads to the player as a city where half the blocks are
    // at a different time of night.
    const uniforms: readonly (readonly [string, number])[] = [
      ["u_nightFactor", clampUnit(state.nightFactor)],
      ["u_localTimeHours", ((state.localTimeHours % 24) + 24) % 24],
      ["u_buildingProxyWeight", clampUnit(state.buildingProxyWeight)],
      ["u_buildingAggregateWeight", clampUnit(state.buildingAggregateWeight)],
      ["u_floorWeight", clampUnit(state.floorWeight)],
      ["u_windowWeight", clampUnit(state.windowWeight)],
      ["u_localLightInteractionWeight", clampUnit(state.localLightInteractionWeight)]
    ];
    for (const [name, value] of uniforms) {
      this.shader.setUniform(name, value);
      this.irregularShader.setUniform(name, value);
    }
    this.massingShader.setUniform("u_nightFactor", clampUnit(state.nightFactor));
    this.massingShader.setUniform("u_buildingProxyWeight", clampUnit(state.buildingProxyWeight));
    this.massingShader.setUniform(
      "u_buildingAggregateWeight",
      clampUnit(state.buildingAggregateWeight)
    );
  }

  get stats(): BuildingChunkManagerStats {
    let vertices = 0;
    let triangles = 0;
    let glbBytes = 0;
    for (const chunk of this.loaded.values()) {
      vertices += chunk.metrics.vertices;
      triangles += chunk.metrics.triangles;
      glbBytes += chunk.metrics.glbBytes;
    }
    return {
      residentChunks: this.loaded.size,
      pendingChunks: this.pending.size + this.uploadWaiters.length + this.uploadsInFlight,
      workerQueue: this.pending.size,
      gpuUploadQueue: this.uploadWaiters.length,
      vertices,
      triangles,
      glbBytes,
      workerLastMs: this.workerLastMs,
      workerMaxMs: this.workerMaxMs,
      uploadLastMs: this.uploadLastMs,
      uploadMaxMs: this.uploadMaxMs,
      transferredBytes: this.transferredBytes,
      uploadsInFlight: this.uploadsInFlight
    };
  }

  /** Constant-time queue counters for the per-frame governor and benchmark sampler. */
  get queueDepth(): BuildingChunkQueueDepth {
    return {
      pendingChunks: this.pending.size + this.uploadWaiters.length + this.uploadsInFlight,
      workerQueue: this.pending.size,
      gpuUploadQueue: this.uploadWaiters.length,
      uploadsInFlight: this.uploadsInFlight
    };
  }

  /** Constant-time cumulative attribution; callers receive a snapshot copy. */
  get lifecycleTelemetry(): BuildingChunkLifecycleTelemetry {
    return {
      ...this.lifecycle,
      tiers: {
        massing: { ...this.lifecycle.tiers.massing },
        structural: { ...this.lifecycle.tiers.structural },
        full: { ...this.lifecycle.tiers.full }
      },
      massingGeneration: { ...this.lifecycle.massingGeneration },
      worker: { ...this.lifecycle.worker },
      uploadWait: { ...this.lifecycle.uploadWait },
      upload: { ...this.lifecycle.upload },
      unload: { ...this.lifecycle.unload }
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const chunkId of [...this.loaded.keys()]) this.unloadChunk(chunkId);
    this.removeUploadPump();
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    for (const request of this.pending.values()) {
      this.lifecycle.worker.failures += 1;
      this.recordWorkTiming(this.lifecycle.worker, request.startedAt);
      request.reject(new Error("BuildingChunkManager was destroyed."));
    }
    this.pending.clear();
    for (const waiter of this.uploadWaiters) {
      waiter.reject(new Error("BuildingChunkManager was destroyed."));
    }
    this.uploadWaiters.length = 0;
    if (!this.shader.isDestroyed()) this.shader.destroy();
    if (!this.massingShader.isDestroyed()) this.massingShader.destroy();
    if (!this.irregularShader.isDestroyed()) this.irregularShader.destroy();
  }

  private acquireUploadSlot(): Promise<void> {
    if (this.destroyed) return Promise.reject(new Error("BuildingChunkManager was destroyed."));
    const started = performance.now();
    this.lifecycle.uploadWait.requests += 1;
    return new Promise<void>((resolve, reject) => {
      this.uploadWaiters.push({
        resolve: () => {
          this.lifecycle.uploadWait.completions += 1;
          this.recordWorkTiming(this.lifecycle.uploadWait, started);
          resolve();
        },
        reject: (error) => {
          this.lifecycle.uploadWait.failures += 1;
          this.recordWorkTiming(this.lifecycle.uploadWait, started);
          reject(error);
        }
      });
    });
  }

  private drawDistance(descriptor: BuildingChunkDescriptor): number {
    if (descriptor.generatedMassing || descriptor.representationTier === "massing") {
      return this.generatedMassingRadius;
    }
    if (descriptor.representationTier === "structural") return this.structuralRadius;
    if (descriptor.representationTier === "full") return this.fullGeometryRadius;
    return (descriptor.maximumDrawDistanceMeters ?? 60_000) * this.detailBudget;
  }

  private distanceDisplayCondition(descriptor: BuildingChunkDescriptor): DistanceDisplayCondition {
    if (descriptor.representationTier && descriptor.representationTier === this.forcedTier) {
      return new DistanceDisplayCondition(0, Number.MAX_VALUE);
    }
    return new DistanceDisplayCondition(
      // Massing is the persistent semantic identity layer, not merely the far
      // half of a mutually-exclusive distance band. Keeping it resident from
      // zero prevents a high-altitude camera (small slant distance, coarse MPP)
      // from replacing a 40k-building city with the capped 4k structural tier.
      descriptor.representationTier === "massing"
        ? 0
        : descriptor.representationTier === "structural"
          ? this.fullGeometryRadius * 0.86
          : Math.max(0, descriptor.minimumDrawDistanceMeters ?? 0),
      this.drawDistance(descriptor)
    );
  }

  private generateChunk(descriptor: BuildingChunkDescriptor): Promise<GeneratedChunk> {
    const requestId = this.nextRequestId++;
    const request: BuildingChunkWorkerRequest = {
      requestId,
      chunkId: descriptor.id,
      buildings: descriptor.buildings,
      irregularBuildings: descriptor.irregularBuildings,
      longitudeDegrees: descriptor.longitudeDegrees,
      latitudeDegrees: descriptor.latitudeDegrees
    };
    this.lifecycle.worker.requests += 1;
    return new Promise<GeneratedChunk>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, startedAt: performance.now() });
      const worker = this.workers[this.nextWorker];
      this.nextWorker = (this.nextWorker + 1) % this.workers.length;
      worker.postMessage(request);
    });
  }

  private generateImmediateMassingChunk(descriptor: BuildingChunkDescriptor): GeneratedChunk {
    const glb = buildBuildingChunkGlb(descriptor.buildings);
    return {
      glb,
      metrics: {
        vertices: descriptor.buildings.length * 24,
        triangles: descriptor.buildings.length * 12,
        instances: descriptor.buildings.length,
        glbBytes: glb.byteLength
      }
    };
  }

  private onWorkerResponse(response: BuildingChunkWorkerResponse): void {
    const request = this.pending.get(response.requestId);
    if (!request) return;
    this.pending.delete(response.requestId);
    this.recordWorkTiming(this.lifecycle.worker, request.startedAt);
    this.workerLastMs = this.lifecycle.worker.lastMs;
    this.workerMaxMs = this.lifecycle.worker.maxMs;
    if ("error" in response) {
      this.lifecycle.worker.failures += 1;
      request.reject(new Error(response.error));
    } else {
      this.lifecycle.worker.completions += 1;
      this.transferredBytes += response.glb.byteLength;
      request.resolve({ glb: response.glb, metrics: response.metrics });
    }
  }

  private evictLeastRecentlyUsed(): void {
    if (this.loaded.size <= this.maximumLoadedChunks) return;
    let oldest: LoadedChunk | undefined;
    for (const chunk of this.loaded.values()) {
      if (!oldest || chunk.lastTouched < oldest.lastTouched) oldest = chunk;
    }
    if (oldest) {
      this.lifecycle.lruEvictions += 1;
      this.unloadChunk(oldest.descriptor.id);
    }
  }

  private representationTier(descriptor: BuildingChunkDescriptor): BuildingRepresentationTier {
    return descriptor.representationTier ?? "full";
  }

  private recordTiming(telemetry: BuildingChunkTimingTelemetry, startedAt: number): void {
    const elapsed = Math.max(0, performance.now() - startedAt);
    telemetry.count += 1;
    telemetry.lastMs = elapsed;
    telemetry.totalMs += elapsed;
    telemetry.maxMs = Math.max(telemetry.maxMs, elapsed);
  }

  private recordWorkTiming(telemetry: BuildingChunkWorkTelemetry, startedAt: number): void {
    const elapsed = Math.max(0, performance.now() - startedAt);
    telemetry.lastMs = elapsed;
    telemetry.totalMs += elapsed;
    telemetry.maxMs = Math.max(telemetry.maxMs, elapsed);
  }
}
