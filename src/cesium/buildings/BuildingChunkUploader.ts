/**
 * The render-thread end of procedural buildings: turns chunks the building
 * world built into Cesium models, a bounded number per frame.
 *
 * Nothing here is O(buildings). Geometry, GLB encoding and every decision
 * about which buildings exist arrived finished from the worker; this class
 * owns only the models, their draw ranges, visibility and night uniforms.
 * Uploads are paced on `postRender`, city-existence massing first.
 */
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
import { getWorldPerfIsolationAtBoot } from "../../game/WorldPerfBenchmarkConfig";
import type { BuildingChunkMetrics } from "../../world/buildings/BuildingRenderTypes";
import type { BuildingTier, BuiltBuildingChunk } from "../../world/buildings/BuildingWorldProtocol";

function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

const TIER_PRIORITY: Record<BuildingTier, number> = { massing: 0, structural: 1, full: 2 };

type ChunkPlacement = Omit<BuiltBuildingChunk, "glb">;

interface LoadedChunk {
  chunk: ChunkPlacement;
  model: Model;
  lastTouched: number;
  metrics: BuildingChunkMetrics;
}

interface QueuedChunk {
  chunk: BuiltBuildingChunk;
  generation: number;
  queuedAt: number;
}

export interface BuildingChunkUploaderStats {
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
  tiers: Record<BuildingTier, BuildingChunkTierLifecycleTelemetry>;
  /** GLB encoding in the building-world worker, as reported with each chunk. */
  worker: BuildingChunkWorkTelemetry;
  uploadWait: BuildingChunkWorkTelemetry;
  upload: BuildingChunkWorkTelemetry;
  unload: BuildingChunkTimingTelemetry;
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

export class BuildingChunkUploader {
  private readonly shader: CustomShader;
  private readonly massingShader: CustomShader;
  private readonly irregularShader: CustomShader;
  private readonly loaded = new Map<string, LoadedChunk>();
  private readonly queue: QueuedChunk[] = [];
  private readonly generations = new Map<string, number>();
  private readonly removeUploadPump: () => void;
  private uploadsPerFrame = 1;
  private uploadFrameCounter = 0;
  private detailBudget = 1;
  private generatedMassingRadius = 160_000;
  private structuralRadius = 48_000;
  private fullGeometryRadius = 8_000;
  private forcedTier?: BuildingTier;
  private destroyed = false;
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
    private readonly maximumLoadedChunks = 96
  ) {
    this.shader = createBuildingFacadeShader();
    this.massingShader = createBuildingMassingShader();
    this.irregularShader = createIrregularBuildingFacadeShader();
    const emissionValue = getWorldPerfIsolationAtBoot() !== "no-building-emission" ? 1 : 0;
    this.shader.setUniform("u_emissionEnabled", emissionValue);
    this.massingShader.setUniform("u_emissionEnabled", emissionValue);
    this.irregularShader.setUniform("u_emissionEnabled", emissionValue);
    // A bounded number of model starts per rendered frame keeps a burst of
    // finished chunks from turning into one long main-thread hitch.
    this.removeUploadPump = this.viewer.scene.postRender.addEventListener(() => this.pump());
  }

  /** A chunk built by the worker. Supersedes any earlier chunk with the same id. */
  deliver(chunk: BuiltBuildingChunk): void {
    if (this.destroyed) return;
    this.lifecycle.loadRequests += 1;
    this.lifecycle.tiers[chunk.tier].loadRequests += 1;
    this.lifecycle.worker.requests += 1;
    this.lifecycle.worker.completions += 1;
    this.recordWork(this.lifecycle.worker, chunk.buildMs);
    this.transferredBytes += chunk.glb.byteLength;
    const generation = (this.generations.get(chunk.id) ?? 0) + 1;
    this.generations.set(chunk.id, generation);
    this.lifecycle.uploadWait.requests += 1;
    this.queue.push({ chunk, generation, queuedAt: performance.now() });
  }

  unloadChunk(chunkId: string): void {
    this.generations.set(chunkId, (this.generations.get(chunkId) ?? 0) + 1);
    const chunk = this.loaded.get(chunkId);
    if (!chunk) return;
    const started = performance.now();
    this.loaded.delete(chunkId);
    this.viewer.scene.primitives.remove(chunk.model);
    this.lifecycle.unloads += 1;
    this.lifecycle.tiers[chunk.chunk.tier].unloads += 1;
    this.recordTiming(this.lifecycle.unload, started);
  }

  /** Release every model and every queued upload. */
  clear(): void {
    for (const id of [...this.loaded.keys()]) this.unloadChunk(id);
    for (const queued of this.queue) this.generations.set(queued.chunk.id, queued.generation + 1);
    this.queue.length = 0;
  }

  setUploadBudget(uploadsPerFrame: number): void {
    this.uploadsPerFrame = Math.max(0, Math.min(4, Math.floor(uploadsPerFrame)));
  }

  setDetailBudget(detail: number): void {
    const next = Math.max(0.45, Math.min(1, detail));
    if (Math.abs(next - this.detailBudget) < 0.05) return;
    this.detailBudget = next;
    this.refreshDrawRanges();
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
    this.refreshDrawRanges();
  }

  setVisibility(simple: boolean, irregular: boolean): void {
    if (simple === this.simpleVisible && irregular === this.irregularVisible) return;
    this.simpleVisible = simple;
    this.irregularVisible = irregular;
    for (const chunk of this.loaded.values()) chunk.model.show = this.shown(chunk.chunk);
  }

  setTierVisibility(input: { massing: boolean; structural: boolean; full: boolean }): void {
    if (
      input.massing === this.tierVisibility.massing &&
      input.structural === this.tierVisibility.structural &&
      input.full === this.tierVisibility.full
    )
      return;
    this.tierVisibility = { ...input };
    const forced: BuildingTier | undefined =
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
      chunk.model.show = this.shown(chunk.chunk);
      if (rangeChanged) chunk.model.distanceDisplayCondition = this.drawRange(chunk.chunk);
    }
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
    // Both façade shaders read the identical ladder, so regular and irregular
    // geometry always sit on the same rung of the night.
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

  get stats(): BuildingChunkUploaderStats {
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
      pendingChunks: this.queue.length + this.uploadsInFlight,
      workerQueue: 0,
      gpuUploadQueue: this.queue.length,
      vertices,
      triangles,
      glbBytes,
      workerLastMs: this.lifecycle.worker.lastMs,
      workerMaxMs: this.lifecycle.worker.maxMs,
      uploadLastMs: this.lifecycle.upload.lastMs,
      uploadMaxMs: this.lifecycle.upload.maxMs,
      transferredBytes: this.transferredBytes,
      uploadsInFlight: this.uploadsInFlight
    };
  }

  /** Constant-time queue counters for the per-frame governor and benchmark sampler. */
  get queueDepth(): BuildingChunkQueueDepth {
    return {
      pendingChunks: this.queue.length + this.uploadsInFlight,
      workerQueue: 0,
      gpuUploadQueue: this.queue.length,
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
      worker: { ...this.lifecycle.worker },
      uploadWait: { ...this.lifecycle.uploadWait },
      upload: { ...this.lifecycle.upload },
      unload: { ...this.lifecycle.unload }
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.clear();
    this.destroyed = true;
    this.removeUploadPump();
    if (!this.shader.isDestroyed()) this.shader.destroy();
    if (!this.massingShader.isDestroyed()) this.massingShader.destroy();
    if (!this.irregularShader.isDestroyed()) this.irregularShader.destroy();
  }

  /** Start this frame's uploads, best tier first, oldest first within a tier. */
  private pump(): void {
    this.uploadFrameCounter += 1;
    const starts =
      this.uploadsPerFrame === 0
        ? Number(this.uploadFrameCounter % 12 === 0)
        : this.uploadsPerFrame;
    for (let started = 0; started < starts && this.queue.length > 0; ) {
      let best = 0;
      for (let index = 1; index < this.queue.length; index += 1) {
        const candidate = this.queue[index].chunk.tier;
        if (TIER_PRIORITY[candidate] < TIER_PRIORITY[this.queue[best].chunk.tier]) best = index;
      }
      const [queued] = this.queue.splice(best, 1);
      if (this.generations.get(queued.chunk.id) !== queued.generation) {
        this.lifecycle.staleResults += 1;
        continue;
      }
      this.lifecycle.uploadWait.completions += 1;
      this.recordWork(this.lifecycle.uploadWait, performance.now() - queued.queuedAt);
      void this.upload(queued);
      started += 1;
    }
  }

  private async upload(queued: QueuedChunk): Promise<void> {
    const { chunk, generation } = queued;
    const uploadStarted = performance.now();
    this.uploadsInFlight += 1;
    this.lifecycle.uploadsInFlight = this.uploadsInFlight;
    this.lifecycle.upload.requests += 1;
    try {
      const origin = Cartesian3.fromDegrees(
        chunk.longitudeDegrees,
        chunk.latitudeDegrees,
        chunk.originHeightMeters
      );
      const model = await Model.fromGltfAsync({
        // The GLB itself, parsed in place: no Blob, no object URL, no fetch.
        gltf: new Uint8Array(chunk.glb),
        modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
        upAxis: Axis.Z,
        forwardAxis: Axis.X,
        customShader:
          chunk.tier === "massing"
            ? this.massingShader
            : chunk.irregular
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
        // can carry; structural/full buildings retain shadows.
        shadows: chunk.tier === "massing" ? ShadowMode.DISABLED : ShadowMode.RECEIVE_ONLY,
        enableVerticalExaggeration: false,
        distanceDisplayCondition: this.drawRange(chunk)
      } as unknown as Parameters<typeof Model.fromGltfAsync>[0]);
      if (this.destroyed || this.generations.get(chunk.id) !== generation) {
        this.lifecycle.staleResults += 1;
        if (!model.isDestroyed()) model.destroy();
        return;
      }
      // A newer delivery of the same id replaces whatever was resident.
      const previous = this.loaded.get(chunk.id);
      if (previous) this.viewer.scene.primitives.remove(previous.model);
      model.show = this.shown(chunk);
      this.viewer.scene.primitives.add(model);
      const placement: ChunkPlacement = { ...chunk };
      delete (placement as Partial<BuiltBuildingChunk>).glb;
      this.loaded.set(chunk.id, {
        chunk: placement,
        model,
        lastTouched: performance.now(),
        metrics: chunk.metrics
      });
      this.lifecycle.tiers[chunk.tier].loads += 1;
      this.lifecycle.upload.completions += 1;
      this.evictLeastRecentlyUsed();
    } catch (error) {
      this.lifecycle.upload.failures += 1;
      if (!this.destroyed) console.warn(`Unable to upload building chunk ${chunk.id}.`, error);
    } finally {
      this.uploadsInFlight -= 1;
      this.lifecycle.uploadsInFlight = this.uploadsInFlight;
      this.recordWork(this.lifecycle.upload, performance.now() - uploadStarted);
    }
  }

  private shown(chunk: ChunkPlacement): boolean {
    const typeVisible = chunk.irregular ? this.irregularVisible : this.simpleVisible;
    return typeVisible && this.tierVisibility[chunk.tier];
  }

  private refreshDrawRanges(): void {
    for (const chunk of this.loaded.values()) {
      chunk.model.distanceDisplayCondition = this.drawRange(chunk.chunk);
    }
  }

  private drawDistance(chunk: ChunkPlacement): number {
    if (chunk.generatedMassing || chunk.tier === "massing") return this.generatedMassingRadius;
    if (chunk.tier === "structural") return this.structuralRadius;
    if (chunk.tier === "full") return this.fullGeometryRadius;
    return (chunk.maximumDrawDistanceMeters ?? 60_000) * this.detailBudget;
  }

  private drawRange(chunk: ChunkPlacement): DistanceDisplayCondition {
    if (chunk.tier === this.forcedTier) return new DistanceDisplayCondition(0, Number.MAX_VALUE);
    return new DistanceDisplayCondition(
      // Massing is the persistent semantic identity layer, not merely the far
      // half of a mutually-exclusive distance band. Keeping it resident from
      // zero prevents a high-altitude camera (small slant distance, coarse MPP)
      // from replacing a 40k-building city with the capped structural tier.
      chunk.tier === "massing"
        ? 0
        : chunk.tier === "structural"
          ? this.fullGeometryRadius * 0.86
          : Math.max(0, chunk.minimumDrawDistanceMeters ?? 0),
      this.drawDistance(chunk)
    );
  }

  private evictLeastRecentlyUsed(): void {
    if (this.loaded.size <= this.maximumLoadedChunks) return;
    let oldest: LoadedChunk | undefined;
    for (const chunk of this.loaded.values()) {
      if (!oldest || chunk.lastTouched < oldest.lastTouched) oldest = chunk;
    }
    if (oldest) {
      this.lifecycle.lruEvictions += 1;
      this.unloadChunk(oldest.chunk.id);
    }
  }

  private recordTiming(telemetry: BuildingChunkTimingTelemetry, startedAt: number): void {
    const elapsed = Math.max(0, performance.now() - startedAt);
    telemetry.count += 1;
    telemetry.lastMs = elapsed;
    telemetry.totalMs += elapsed;
    telemetry.maxMs = Math.max(telemetry.maxMs, elapsed);
  }

  private recordWork(telemetry: BuildingChunkWorkTelemetry, elapsedMs: number): void {
    const elapsed = Math.max(0, elapsedMs);
    telemetry.lastMs = elapsed;
    telemetry.totalMs += elapsed;
    telemetry.maxMs = Math.max(telemetry.maxMs, elapsed);
  }
}
