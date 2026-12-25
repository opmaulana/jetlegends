/**
 * The building world as it runs in its worker, independent of messaging.
 *
 * `buildingWorld.worker.ts` binds it to `self.onmessage`; tests and
 * Worker-less environments run it inline. It owns the pipeline, mirrors the
 * render thread's terrain grids, builds every chunk GLB itself, and emits one
 * event batch per tick.
 */
import {
  ElevationStore,
  elevationTileKey,
  geographicTileRectangle,
  type TileAddress
} from "../elevation/ElevationGrid";
import type { GroundSource } from "../elevation/GroundSource";
import { isGlobalAddressable } from "../semantic/SemanticWorld";
import { WorldTileAvailability } from "../semantic/WorldTileAvailability";
import type { ObstructionLightSet, BuildingRenderSink } from "./BuildingAdmissionPlanner";
import { BuildingPipeline } from "./BuildingPipeline";
import type { BuildingChunkDescriptor, BuildingChunkMetrics } from "./BuildingRenderTypes";
import type {
  BuildingWorldBatch,
  BuildingWorldCommand,
  BuildingWorldEvent,
  BuiltBuildingChunk
} from "./BuildingWorldProtocol";
import { buildBuildingChunkGlb } from "./buildBuildingChunkGlb";
import { buildIrregularBuildingChunkGlb } from "./buildIrregularBuildingChunkGlb";
import { readBuildingIndexArmFromStorage } from "./BuildingSpatialIndex";
import { readGeneratedInvalidationArmFromStorage } from "./GeneratedInvalidationArm";
import { readLocalCountArmFromStorage } from "./LocalCountArm";

const TELEMETRY_INTERVAL_MS = 500;

function irregularMetrics(glb: ArrayBuffer, instances: number): BuildingChunkMetrics {
  const view = new DataView(glb);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLength)).trim()) as {
    accessors: { count: number }[];
  };
  return {
    vertices: json.accessors[0]?.count ?? 0,
    triangles: Math.floor((json.accessors[4]?.count ?? 0) / 3),
    instances,
    glbBytes: glb.byteLength
  };
}

/** Build a chunk's GLB here, so nothing O(buildings) reaches the render thread. */
export function buildChunk(
  descriptor: BuildingChunkDescriptor,
  now: () => number
): BuiltBuildingChunk {
  const startedAt = now();
  const irregular = (descriptor.irregularBuildings?.length ?? 0) > 0;
  const glb = irregular
    ? buildIrregularBuildingChunkGlb({
        buildings: descriptor.irregularBuildings!,
        longitudeDegrees: descriptor.longitudeDegrees,
        latitudeDegrees: descriptor.latitudeDegrees
      })
    : buildBuildingChunkGlb(descriptor.buildings);
  const metrics = irregular
    ? irregularMetrics(glb, descriptor.irregularBuildings!.length)
    : {
        vertices: descriptor.buildings.length * 24,
        triangles: descriptor.buildings.length * 12,
        instances: descriptor.buildings.length,
        glbBytes: glb.byteLength
      };
  return {
    id: descriptor.id,
    tier: descriptor.representationTier ?? "full",
    longitudeDegrees: descriptor.longitudeDegrees,
    latitudeDegrees: descriptor.latitudeDegrees,
    originHeightMeters: descriptor.originHeightMeters,
    minimumDrawDistanceMeters: descriptor.minimumDrawDistanceMeters,
    maximumDrawDistanceMeters: descriptor.maximumDrawDistanceMeters,
    generatedMassing: descriptor.generatedMassing ?? false,
    irregular,
    glb,
    metrics,
    buildMs: now() - startedAt
  };
}

/**
 * Ground for the worker: heights from the mirrored grids, readiness from the
 * render thread's elevation service. A tile is ready once the render thread
 * has said it settled (its grids, or its fallback ancestor's, sent first).
 * Should a later eviction leave a settled tile with no covering grid, it is
 * forgotten and requested again rather than sampled as missing ground.
 */
export class WorkerGround implements GroundSource {
  readonly store = new ElevationStore();
  private readonly settled = new Map<number, { tile: TileAddress; sampleable: boolean }>();
  private readonly waiting = new Map<number, (() => void)[]>();
  private readonly requested = new Set<number>();
  requests = 0;

  constructor(private readonly requestTiles: (tiles: TileAddress[]) => void) {}

  sample(longitude: number, latitude: number): number | undefined {
    return this.store.sample(longitude, latitude);
  }

  areTilesReady(tiles: readonly TileAddress[]): boolean {
    return tiles.every((tile) => this.settled.has(elevationTileKey(tile)));
  }

  ensureTiles(tiles: readonly TileAddress[]): Promise<void> {
    const missing = tiles.filter((tile) => !this.settled.has(elevationTileKey(tile)));
    if (missing.length === 0) return Promise.resolve();
    const toRequest = missing.filter((tile) => !this.requested.has(elevationTileKey(tile)));
    for (const tile of toRequest) this.requested.add(elevationTileKey(tile));
    if (toRequest.length > 0) {
      this.requests += 1;
      this.requestTiles(toRequest);
    }
    return Promise.all(
      missing.map(
        (tile) =>
          new Promise<void>((resolve) => {
            const key = elevationTileKey(tile);
            const waiters = this.waiting.get(key) ?? [];
            waiters.push(resolve);
            this.waiting.set(key, waiters);
          })
      )
    ).then(() => undefined);
  }

  markSettled(tiles: readonly TileAddress[]): void {
    for (const tile of tiles) {
      const key = elevationTileKey(tile);
      this.requested.delete(key);
      this.settled.set(key, { tile, sampleable: this.covers(tile) });
      const waiters = this.waiting.get(key);
      this.waiting.delete(key);
      for (const waiter of waiters ?? []) waiter();
    }
  }

  drop(tiles: readonly TileAddress[]): void {
    for (const tile of tiles) this.store.drop(tile);
    for (const [key, entry] of this.settled) {
      if (entry.sampleable && !this.covers(entry.tile)) this.settled.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
    this.settled.clear();
    this.requested.clear();
  }

  private covers(tile: TileAddress): boolean {
    const rectangle = geographicTileRectangle(tile);
    return (
      this.store.levelAt(
        (rectangle.west + rectangle.east) / 2,
        (rectangle.south + rectangle.north) / 2
      ) >= 0
    );
  }
}

export class BuildingWorldHost {
  private pipeline?: BuildingPipeline;
  private availability?: WorldTileAvailability;
  readonly ground: WorkerGround;
  private batch: BuildingWorldEvent[] = [];
  private transfer: Transferable[] = [];
  private lastTelemetryMs = Number.NEGATIVE_INFINITY;
  private chunksBuilt = 0;
  private chunkBuildMs = 0;
  private chunkBuildMaxMs = 0;
  private chunkBytes = 0;

  constructor(
    private readonly post: (batch: BuildingWorldBatch, transfer: Transferable[]) => void,
    private readonly now: () => number = () => performance.now(),
    private readonly fetchImpl?: typeof fetch
  ) {
    this.ground = new WorkerGround((tiles) => {
      this.emit({ type: "ground:ensure", tiles });
      // Readiness requests must not wait for the next frame tick.
      this.flush();
    });
  }

  handle(command: BuildingWorldCommand): void {
    try {
      this.apply(command);
    } catch (error) {
      this.emit({
        type: "error",
        message: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)
      });
    }
    this.flush();
  }

  private apply(command: BuildingWorldCommand): void {
    switch (command.type) {
      case "configure":
        this.configure(command);
        return;
      case "frame": {
        const startedAt = this.now();
        try {
          this.pipeline?.update(command.frame, command.budgetMs);
        } finally {
          this.emit({ type: "tick", tick: command.tick, tickMs: this.now() - startedAt });
        }
        if (this.pipeline && this.now() - this.lastTelemetryMs >= TELEMETRY_INTERVAL_MS) {
          this.lastTelemetryMs = this.now();
          this.emit({
            type: "telemetry",
            telemetry: {
              pipeline: this.pipeline.telemetry,
              availability: this.availability?.stats,
              chunksBuilt: this.chunksBuilt,
              chunkBuildMs: this.chunkBuildMs,
              chunkBuildMaxMs: this.chunkBuildMaxMs,
              chunkBytes: this.chunkBytes,
              groundRequests: this.ground.requests
            }
          });
        }
        return;
      }
      case "layers":
        this.pipeline?.setLayers(command.layers);
        return;
      case "freeze":
        this.pipeline?.freeze(command.frozen);
        return;
      case "osm":
        this.pipeline?.applyOsmCoverage(command.delta);
        return;
      case "elevation:put":
        for (const grid of command.grids) this.ground.store.put(grid);
        return;
      case "elevation:drop":
        this.ground.drop(command.tiles);
        return;
      case "ground:settled":
        this.ground.markSettled(command.tiles);
        return;
      case "destroy":
        this.pipeline?.destroy();
        this.pipeline = undefined;
        this.ground.clear();
        return;
    }
  }

  private configure(command: Extract<BuildingWorldCommand, { type: "configure" }>): void {
    // The DEV arms read `globalThis.localStorage`, which a worker lacks; give
    // them the render thread's values, read-only.
    const storage = command.storage;
    const scope = globalThis as { localStorage?: Pick<Storage, "getItem"> };
    if (!scope.localStorage) {
      scope.localStorage = { getItem: (key: string) => storage[key] ?? null };
    }
    readBuildingIndexArmFromStorage();
    readGeneratedInvalidationArmFromStorage();
    readLocalCountArmFromStorage();
    const { manifest } = command.config;
    if (isGlobalAddressable(manifest) && manifest.availability && manifest.worldRevision) {
      this.availability = new WorldTileAvailability({
        endpoint: manifest.availability,
        worldRevision: manifest.worldRevision,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {})
      });
    }
    this.pipeline?.destroy();
    this.pipeline = new BuildingPipeline(
      command.config,
      this.ground,
      this.sink,
      this.availability,
      this.now
    );
  }

  private readonly sink: BuildingRenderSink = {
    loadChunk: (descriptor) => {
      const chunk = buildChunk(descriptor, this.now);
      this.chunksBuilt += 1;
      this.chunkBuildMs += chunk.buildMs;
      this.chunkBuildMaxMs = Math.max(this.chunkBuildMaxMs, chunk.buildMs);
      this.chunkBytes += chunk.glb.byteLength;
      this.emit({ type: "chunk", chunk }, [chunk.glb]);
    },
    unloadChunk: (id) => {
      // A chunk built and dropped within one tick never needs to cross threads.
      const pending = this.batch.findIndex(
        (event) => event.type === "chunk" && event.chunk.id === id
      );
      if (pending >= 0) {
        const [event] = this.batch.splice(pending, 1);
        if (event.type === "chunk") {
          this.transfer = this.transfer.filter((buffer) => buffer !== event.chunk.glb);
        }
      }
      this.emit({ type: "unload", id });
    },
    setObstruction: (key: string, lights: ObstructionLightSet | undefined) => {
      this.emit(
        { type: "obstruction", key, lights },
        lights ? [lights.positions.buffer, lights.profiles.buffer] : []
      );
    }
  };

  private emit(event: BuildingWorldEvent, transfer: Transferable[] = []): void {
    this.batch.push(event);
    if (transfer.length > 0) this.transfer.push(...transfer);
  }

  private flush(): void {
    if (this.batch.length === 0) return;
    const batch = { events: this.batch };
    const transfer = this.transfer;
    this.batch = [];
    this.transfer = [];
    this.post(batch, transfer);
  }
}
