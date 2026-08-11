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
import { createIrregularBuildingFacadeShader } from "./IrregularBuildingFacadeShader";
import type {
  BuildingChunkDescriptor,
  BuildingChunkMetrics,
  BuildingChunkWorkerRequest,
  BuildingChunkWorkerResponse
} from "./BuildingTypes";

interface PendingRequest {
  resolve: (generated: GeneratedChunk) => void;
  reject: (error: Error) => void;
  startedAt: number;
}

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
}

interface UploadWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Streams one draw-call model per city chunk. Geometry creation stays in a
 * worker; the main thread only uploads completed GLBs and attaches Cesium
 * models at local East-North-Up anchors.
 */
export class BuildingChunkManager {
  private readonly shader: CustomShader;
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
  private destroyed = false;
  private workerLastMs = 0;
  private workerMaxMs = 0;
  private uploadLastMs = 0;
  private uploadMaxMs = 0;
  private transferredBytes = 0;

  constructor(
    private readonly viewer: Viewer,
    private readonly maximumLoadedChunks = 96,
    workerCount = Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 4) - 2))
  ) {
    this.shader = createBuildingFacadeShader();
    this.irregularShader = createIrregularBuildingFacadeShader();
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
    const existing = this.loaded.get(descriptor.id);
    if (existing) {
      existing.lastTouched = performance.now();
      return existing.model;
    }
    if (descriptor.buildings.length === 0 && !descriptor.irregularBuildings?.length) {
      return undefined;
    }

    const generation = (this.generations.get(descriptor.id) ?? 0) + 1;
    this.generations.set(descriptor.id, generation);
    const generated = await this.generateChunk(descriptor);
    if (this.destroyed || this.generations.get(descriptor.id) !== generation) return undefined;
    await this.acquireUploadSlot();
    if (this.destroyed || this.generations.get(descriptor.id) !== generation) return undefined;

    const uploadStarted = performance.now();
    const objectUrl = URL.createObjectURL(new Blob([generated.glb], { type: "model/gltf-binary" }));
    let model: Model;
    try {
      const origin = Cartesian3.fromDegrees(
        descriptor.longitudeDegrees,
        descriptor.latitudeDegrees,
        descriptor.originHeightMeters
      );
      model = await Model.fromGltfAsync({
        url: objectUrl,
        modelMatrix: Transforms.eastNorthUpToFixedFrame(origin),
        upAxis: Axis.Z,
        forwardAxis: Axis.X,
        customShader: descriptor.irregularBuildings?.length ? this.irregularShader : this.shader,
        allowPicking: false,
        asynchronous: true,
        incrementallyLoadTextures: false,
        releaseGltfJson: true,
        cull: true,
        backFaceCulling: true,
        shadows: ShadowMode.RECEIVE_ONLY,
        enableVerticalExaggeration: false,
        distanceDisplayCondition: new DistanceDisplayCondition(0, this.drawDistance(descriptor))
      });
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    if (this.destroyed || this.generations.get(descriptor.id) !== generation) {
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
    this.uploadLastMs = performance.now() - uploadStarted;
    this.uploadMaxMs = Math.max(this.uploadMaxMs, this.uploadLastMs);
    this.evictLeastRecentlyUsed();
    return model;
  }

  setUploadBudget(uploadsPerFrame: number): void {
    this.uploadsPerFrame = Math.max(0, Math.min(4, Math.floor(uploadsPerFrame)));
  }

  setDetailBudget(detail: number): void {
    const next = Math.max(0.45, Math.min(1, detail));
    if (Math.abs(next - this.detailBudget) < 0.05) return;
    this.detailBudget = next;
    for (const chunk of this.loaded.values()) {
      chunk.model.distanceDisplayCondition = new DistanceDisplayCondition(
        0,
        this.drawDistance(chunk.descriptor)
      );
    }
  }

  setGeneratedMassingRadius(radiusMeters: number): void {
    const next = Math.max(60_000, radiusMeters);
    if (Math.abs(next - this.generatedMassingRadius) < 5_000) return;
    this.generatedMassingRadius = next;
    for (const chunk of this.loaded.values()) {
      if (!chunk.descriptor.generatedMassing) continue;
      chunk.model.distanceDisplayCondition = new DistanceDisplayCondition(0, next);
    }
  }

  touchChunk(chunkId: string): void {
    const chunk = this.loaded.get(chunkId);
    if (chunk) chunk.lastTouched = performance.now();
  }

  setVisibility(simple: boolean, irregular: boolean): void {
    for (const chunk of this.loaded.values()) {
      chunk.model.show = chunk.descriptor.irregularBuildings?.length ? irregular : simple;
    }
  }

  unloadChunk(chunkId: string): void {
    this.generations.set(chunkId, (this.generations.get(chunkId) ?? 0) + 1);
    const chunk = this.loaded.get(chunkId);
    if (!chunk) return;
    this.loaded.delete(chunkId);
    this.viewer.scene.primitives.remove(chunk.model);
  }

  setNightFactor(factor: number): void {
    this.shader.setUniform("u_nightFactor", Math.min(1, Math.max(0, factor)));
    this.irregularShader.setUniform("u_nightFactor", Math.min(1, Math.max(0, factor)));
  }

  setNightState(state: {
    nightFactor: number;
    localTimeHours: number;
    buildingAggregateWeight: number;
    floorWeight: number;
    windowWeight: number;
  }): void {
    this.shader.setUniform("u_nightFactor", Math.min(1, Math.max(0, state.nightFactor)));
    this.shader.setUniform("u_localTimeHours", ((state.localTimeHours % 24) + 24) % 24);
    this.shader.setUniform(
      "u_buildingAggregateWeight",
      Math.min(1, Math.max(0, state.buildingAggregateWeight))
    );
    this.shader.setUniform("u_floorWeight", Math.min(1, Math.max(0, state.floorWeight)));
    this.shader.setUniform("u_windowWeight", Math.min(1, Math.max(0, state.windowWeight)));
    this.irregularShader.setUniform("u_nightFactor", Math.min(1, Math.max(0, state.nightFactor)));
    this.irregularShader.setUniform("u_localTimeHours", ((state.localTimeHours % 24) + 24) % 24);
    this.irregularShader.setUniform(
      "u_buildingAggregateWeight",
      Math.min(1, Math.max(0, state.buildingAggregateWeight))
    );
    this.irregularShader.setUniform("u_floorWeight", Math.min(1, Math.max(0, state.floorWeight)));
    this.irregularShader.setUniform("u_windowWeight", Math.min(1, Math.max(0, state.windowWeight)));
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
      pendingChunks: this.pending.size + this.uploadWaiters.length,
      workerQueue: this.pending.size,
      gpuUploadQueue: this.uploadWaiters.length,
      vertices,
      triangles,
      glbBytes,
      workerLastMs: this.workerLastMs,
      workerMaxMs: this.workerMaxMs,
      uploadLastMs: this.uploadLastMs,
      uploadMaxMs: this.uploadMaxMs,
      transferredBytes: this.transferredBytes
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
      request.reject(new Error("BuildingChunkManager was destroyed."));
    }
    this.pending.clear();
    for (const waiter of this.uploadWaiters) {
      waiter.reject(new Error("BuildingChunkManager was destroyed."));
    }
    this.uploadWaiters.length = 0;
    if (!this.shader.isDestroyed()) this.shader.destroy();
    if (!this.irregularShader.isDestroyed()) this.irregularShader.destroy();
  }

  private acquireUploadSlot(): Promise<void> {
    if (this.destroyed) return Promise.reject(new Error("BuildingChunkManager was destroyed."));
    return new Promise<void>((resolve, reject) => {
      this.uploadWaiters.push({ resolve, reject });
    });
  }

  private drawDistance(descriptor: BuildingChunkDescriptor): number {
    if (descriptor.generatedMassing) return this.generatedMassingRadius;
    return (descriptor.maximumDrawDistanceMeters ?? 60_000) * this.detailBudget;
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
    return new Promise<GeneratedChunk>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, startedAt: performance.now() });
      const worker = this.workers[this.nextWorker];
      this.nextWorker = (this.nextWorker + 1) % this.workers.length;
      worker.postMessage(request);
    });
  }

  private onWorkerResponse(response: BuildingChunkWorkerResponse): void {
    const request = this.pending.get(response.requestId);
    if (!request) return;
    this.pending.delete(response.requestId);
    this.workerLastMs = performance.now() - request.startedAt;
    this.workerMaxMs = Math.max(this.workerMaxMs, this.workerLastMs);
    if ("error" in response) request.reject(new Error(response.error));
    else {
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
    if (oldest) this.unloadChunk(oldest.descriptor.id);
  }
}
