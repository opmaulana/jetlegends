export type PreparedRoadMetricComponent = "pavement" | "shoulder" | "marking" | "connector";

export interface PreparedRoadMetricGeometryKeyInput {
  readonly batchId: string;
  readonly semanticRevision: number;
  readonly tier: "FULL_METRIC";
  readonly styleRevision: string;
}

/** Camera relevance is deliberately absent: it selects a tier, not geometry. */
export function preparedRoadMetricGeometryKey(input: PreparedRoadMetricGeometryKeyInput): string {
  return [input.batchId, input.semanticRevision, input.tier, input.styleRevision].join("|");
}

/**
 * Reusable CPU payload. It deliberately contains no Primitive, Geometry,
 * GeometryInstance, Appearance or Material owner. Consumers copy the typed
 * arrays when constructing a Cesium resource, so Cesium cannot mutate cache
 * authority during its synchronous geometry pipeline.
 */
export interface PreparedRoadMetricPayload {
  readonly id: string;
  readonly component: PreparedRoadMetricComponent;
  readonly values: Float64Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly boundingCenter: readonly [number, number, number];
  readonly boundingRadius: number;
  readonly vertices: number;
  readonly triangles: number;
}

export interface PreparedRoadMetricGeometry {
  readonly key: string;
  readonly batchId: string;
  readonly semanticRevision: number;
  readonly styleRevision: string;
  readonly payloads: ReadonlyMap<string, PreparedRoadMetricPayload>;
  readonly bytes: number;
  readonly vertices: number;
  readonly instances: number;
  readonly prepareCpuMs: number;
}

export function preparedRoadMetricPayloadKey(
  component: PreparedRoadMetricComponent,
  id: string
): string {
  return `${component}|${id}`;
}

export function preparedRoadMetricPayloadBytes(payload: PreparedRoadMetricPayload): number {
  // Typed array backing stores dominate. The fixed metadata estimate keeps the
  // cache bound honest without pretending JS object overhead can be exact.
  return payload.values.byteLength + payload.indices.byteLength + 96;
}

export interface PreparedRoadMetricCacheTelemetry {
  fullPrepareRequests: number;
  cacheHits: number;
  partialHits: number;
  cacheMisses: number;
  freshGeometryBuilds: number;
  resumedPreparations: number;
  cancelledPreparations: number;
  evictions: number;
  staleSemanticInvalidations: number;
  preparedBatches: number;
  preparedVertices: number;
  preparedInstances: number;
  preparedBytes: number;
  partialPreparationBytes: number;
}

export function emptyPreparedRoadMetricCacheTelemetry(): PreparedRoadMetricCacheTelemetry {
  return {
    fullPrepareRequests: 0,
    cacheHits: 0,
    partialHits: 0,
    cacheMisses: 0,
    freshGeometryBuilds: 0,
    resumedPreparations: 0,
    cancelledPreparations: 0,
    evictions: 0,
    staleSemanticInvalidations: 0,
    preparedBatches: 0,
    preparedVertices: 0,
    preparedInstances: 0,
    preparedBytes: 0,
    partialPreparationBytes: 0
  };
}

interface CacheEntry {
  readonly geometry: PreparedRoadMetricGeometry;
  lastUsed: number;
}

/** Bounded deterministic LRU for semantic CPU geometry only. */
export class PreparedRoadMetricGeometryCache {
  private readonly entries = new Map<string, CacheEntry>();
  private useClock = 0;

  constructor(
    readonly maxBytes: number,
    readonly telemetry: PreparedRoadMetricCacheTelemetry = emptyPreparedRoadMetricCacheTelemetry()
  ) {}

  get(key: string): PreparedRoadMetricGeometry | undefined {
    this.telemetry.fullPrepareRequests += 1;
    const entry = this.entries.get(key);
    if (!entry) {
      this.telemetry.cacheMisses += 1;
      return undefined;
    }
    entry.lastUsed = ++this.useClock;
    this.telemetry.cacheHits += 1;
    return entry.geometry;
  }

  peek(key: string): PreparedRoadMetricGeometry | undefined {
    return this.entries.get(key)?.geometry;
  }

  set(geometry: PreparedRoadMetricGeometry): void {
    this.delete(geometry.key, false);
    this.entries.set(geometry.key, { geometry, lastUsed: ++this.useClock });
    this.telemetry.freshGeometryBuilds += 1;
    this.refreshPopulation();
    this.evictToBound();
  }

  delete(key: string, semanticInvalidation = false): boolean {
    const deleted = this.entries.delete(key);
    if (!deleted) return false;
    if (semanticInvalidation) this.telemetry.staleSemanticInvalidations += 1;
    this.refreshPopulation();
    return true;
  }

  deleteBatch(batchId: string, semanticInvalidation = false): number {
    let deleted = 0;
    for (const [key, entry] of this.entries) {
      if (entry.geometry.batchId !== batchId) continue;
      this.entries.delete(key);
      deleted += 1;
    }
    if (semanticInvalidation) this.telemetry.staleSemanticInvalidations += deleted;
    this.refreshPopulation();
    return deleted;
  }

  clear(): void {
    this.entries.clear();
    this.refreshPopulation();
  }

  private evictToBound(): void {
    while (this.telemetry.preparedBytes > this.maxBytes && this.entries.size > 0) {
      let oldestKey: string | undefined;
      let oldestUse = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.entries) {
        if (entry.lastUsed >= oldestUse) continue;
        oldestKey = key;
        oldestUse = entry.lastUsed;
      }
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
      this.telemetry.evictions += 1;
      this.refreshPopulation();
    }
  }

  private refreshPopulation(): void {
    let bytes = 0;
    let vertices = 0;
    let instances = 0;
    for (const entry of this.entries.values()) {
      bytes += entry.geometry.bytes;
      vertices += entry.geometry.vertices;
      instances += entry.geometry.instances;
    }
    this.telemetry.preparedBatches = this.entries.size;
    this.telemetry.preparedBytes = bytes;
    this.telemetry.preparedVertices = vertices;
    this.telemetry.preparedInstances = instances;
  }
}

export interface IncrementalRoadMetricPreparationOptions<T> {
  readonly key: PreparedRoadMetricGeometryKeyInput;
  readonly sources: readonly T[];
  readonly prepare: (source: T, index: number) => readonly PreparedRoadMetricPayload[];
}

export interface IncrementalRoadMetricPreparationStep {
  readonly completed: boolean;
  readonly processed: number;
  readonly cursor: number;
  readonly elapsedMs: number;
  readonly overrunMs: number;
  readonly worstMicroBatchMs: number;
}

/**
 * One source is the smallest interruptible unit. The elapsed clock is checked
 * after every source, so an unexpectedly expensive source is reported rather
 * than hidden behind an operation-count fiction.
 */
export class IncrementalRoadMetricPreparation<T> {
  readonly key: string;
  cursor = 0;
  worstMicroBatchMs = 0;
  private readonly payloads = new Map<string, PreparedRoadMetricPayload>();
  private bytes = 0;
  private vertices = 0;
  private prepareCpuMs = 0;

  constructor(private readonly options: IncrementalRoadMetricPreparationOptions<T>) {
    this.key = preparedRoadMetricGeometryKey(options.key);
  }

  get partialBytes(): number {
    return this.bytes;
  }

  get completed(): boolean {
    return this.cursor >= this.options.sources.length;
  }

  step(options: {
    budgetMs: number;
    maxSources: number;
    now: () => number;
  }): IncrementalRoadMetricPreparationStep {
    const started = options.now();
    let processed = 0;
    while (!this.completed && processed < options.maxSources) {
      if (processed > 0 && options.now() - started >= options.budgetMs) break;
      const microStarted = options.now();
      const index = this.cursor;
      const payloads = this.options.prepare(this.options.sources[index], index);
      for (const payload of payloads) {
        const payloadKey = preparedRoadMetricPayloadKey(payload.component, payload.id);
        const previous = this.payloads.get(payloadKey);
        if (previous) {
          this.bytes -= preparedRoadMetricPayloadBytes(previous);
          this.vertices -= previous.vertices;
        }
        this.payloads.set(payloadKey, payload);
        this.bytes += preparedRoadMetricPayloadBytes(payload);
        this.vertices += payload.vertices;
      }
      this.cursor += 1;
      processed += 1;
      this.worstMicroBatchMs = Math.max(this.worstMicroBatchMs, options.now() - microStarted);
      if (options.now() - started >= options.budgetMs) break;
    }
    const elapsedMs = options.now() - started;
    this.prepareCpuMs += elapsedMs;
    return {
      completed: this.completed,
      processed,
      cursor: this.cursor,
      elapsedMs,
      overrunMs: Math.max(0, elapsedMs - options.budgetMs),
      worstMicroBatchMs: this.worstMicroBatchMs
    };
  }

  finish(): PreparedRoadMetricGeometry {
    if (!this.completed) throw new Error("Cannot finish an incomplete road metric preparation");
    return {
      key: this.key,
      batchId: this.options.key.batchId,
      semanticRevision: this.options.key.semanticRevision,
      styleRevision: this.options.key.styleRevision,
      payloads: new Map(this.payloads),
      bytes: this.bytes,
      vertices: this.vertices,
      instances: this.payloads.size,
      prepareCpuMs: this.prepareCpuMs
    };
  }
}
