import { SemanticTileCodec } from "./SemanticTileCodec";
import { isTerminalFailure, type WorldTileState } from "./WorldTileState";
import {
  neighboringTiles,
  semanticTileCenterDistanceMeters,
  semanticTileIntersectsRadius,
  semanticTileKey,
  semanticTileUrl,
  webMercatorTileFor,
  type SemanticCoverageMode,
  type SemanticTileAddress,
  type SemanticTileEndpoint,
  type SemanticTileEnvelope,
  type SemanticTileKind
} from "./SemanticWorld";

export interface SemanticStreamPosition {
  latitude: number;
  longitude: number;
  priority?: number;
  /** Optional per-sample probe radius. Predicted samples normally use zero. */
  radius?: number;
  /** Geodesic residency radius used when the manifest supplies an adaptive leaf index. */
  radiusMeters?: number;
}

export interface SemanticTileStreamerStats {
  active: number;
  loaded: number;
  pending: number;
  failed: number;
  features: number;
  bytes: number;
  evictions: number;
  activationPending: number;
  fetchedBytes: number;
  fetchLastMs: number;
  fetchMaxMs: number;
  decodeLastMs: number;
  decodeMaxMs: number;
  activationLastMs: number;
  activationMaxMs: number;
  expectedTiles: number;
  resolvedTiles: number;
  missingTiles: number;
  negativeCachedTiles: number;
  targetRadiusMeters: number;
  actualResidentRadiusMeters: number;
  /** Absent-tile observations under lazy coverage; 0 for indexed packs. */
  lazyMisses: number;
  /** Addresses currently in lazy backoff, awaiting server-side compilation. */
  lazyPending: number;
  /** Object fetches suppressed because tile state says not-ready. */
  stateSuppressed: number;
  /** READY-but-unfetchable observations; must be 0 in a healthy deployment. */
  readyInconsistencies: number;
  /** Served objects that were not valid tiles for their address/revision. */
  corruptObjects: number;
}

export interface SemanticTileQueueDepth {
  pending: number;
  activationPending: number;
}

/** Cumulative, constant-time telemetry for one semantic streaming lifecycle phase. */
export interface SemanticTilePhaseTelemetry {
  count: number;
  lastMs: number;
  totalMs: number;
  maxMs: number;
}

/**
 * Coarse wall-clock attribution for semantic tile streaming.
 *
 * Fetch covers the request plus response-body transfer. Decode covers parsing
 * or binary codec work. Adapt is reported separately because planetary schema
 * adaptation can be materially more expensive than decoding. Activation and
 * deactivation include the configured graph/render callbacks.
 */
export interface SemanticTileStreamerLifecycleTelemetry {
  fetch: SemanticTilePhaseTelemetry;
  decode: SemanticTilePhaseTelemetry;
  adapt: SemanticTilePhaseTelemetry;
  activation: SemanticTilePhaseTelemetry;
  deactivation: SemanticTilePhaseTelemetry;
}

type SemanticTilePhase = keyof SemanticTileStreamerLifecycleTelemetry;

function createPhaseTelemetry(): SemanticTilePhaseTelemetry {
  return { count: 0, lastMs: 0, totalMs: 0, maxMs: 0 };
}

/** Lifecycle of a streamer that has not reported yet (e.g. one running in a worker). */
export function emptyStreamerLifecycle(): SemanticTileStreamerLifecycleTelemetry {
  return {
    fetch: createPhaseTelemetry(),
    decode: createPhaseTelemetry(),
    adapt: createPhaseTelemetry(),
    activation: createPhaseTelemetry(),
    deactivation: createPhaseTelemetry()
  };
}

/** Stats of a streamer that has not reported yet. */
export function emptyStreamerStats(): SemanticTileStreamerStats {
  return {
    active: 0,
    loaded: 0,
    pending: 0,
    failed: 0,
    features: 0,
    bytes: 0,
    evictions: 0,
    activationPending: 0,
    fetchedBytes: 0,
    fetchLastMs: 0,
    fetchMaxMs: 0,
    decodeLastMs: 0,
    decodeMaxMs: 0,
    activationLastMs: 0,
    activationMaxMs: 0,
    expectedTiles: 0,
    resolvedTiles: 0,
    missingTiles: 0,
    negativeCachedTiles: 0,
    targetRadiusMeters: 0,
    actualResidentRadiusMeters: 0,
    lazyMisses: 0,
    lazyPending: 0,
    stateSuppressed: 0,
    readyInconsistencies: 0,
    corruptObjects: 0
  };
}

interface ResidentTile<T> {
  envelope: SemanticTileEnvelope<T>;
  lastTouched: number;
  bytes: number;
}

export interface SemanticTileStreamerOptions<T> {
  kind: SemanticTileKind;
  endpoint: SemanticTileEndpoint;
  overtureRelease: string;
  availableLevels: readonly number[];
  indexedAddresses?: readonly SemanticTileAddress[];
  maximumResidentTiles?: number;
  maximumConcurrentRequests?: number;
  maximumActivationsPerUpdate?: number;
  fetchImpl?: typeof fetch;
  validateFeature?: (feature: T) => boolean;
  /**
   * Translate a decoded envelope's features into the runtime feature shape.
   *
   * The planetary compiler and the regional pack builder publish genuinely
   * different schemas, and the difference is per-tile rather than per-feature,
   * so it cannot be expressed by `validateFeature`. Applied before validation
   * so the validator always sees runtime-shaped features. Absent for indexed
   * packs, which already ship the runtime shape.
   */
  adaptEnvelope?: (envelope: SemanticTileEnvelope<unknown>) => readonly T[];
  onActivate?: (tile: SemanticTileEnvelope<T>) => void;
  onDeactivate?: (tile: SemanticTileEnvelope<T>) => void;
  /**
   * Absent defaults to `indexed-static`, preserving the exact behaviour every
   * regional pack relies on: a 404 is permanent absence.
   */
  coverageMode?: SemanticCoverageMode;
  /** First retry delay for a not-yet-compiled tile under global coverage. */
  lazyRetryBaseMs?: number;
  /** Ceiling for the exponential backoff, so retries never stop but stay rare. */
  lazyRetryMaximumMs?: number;
  /** Notified when a lazily compiled tile is observed absent, to drive warming. */
  onLazyMiss?: (address: SemanticTileAddress) => void;
  /**
   * Authoritative tile state, supplied by `WorldTileAvailability`.
   *
   * When present this is consulted *before* requesting bytes, and an address the
   * registry reports as MISSING/QUEUED/BUILDING is not fetched at all — status
   * polling is the availability endpoint's job, not the object endpoint's. The
   * exponential 404 backoff remains only as the fallback for when no oracle is
   * attached.
   */
  tileState?: (address: SemanticTileAddress) => WorldTileState;
  /**
   * Clock source. Defaults to `performance.now`. Injectable so tests can exercise
   * backoff deterministically instead of sleeping, which makes them independent
   * of host load.
   */
  now?: () => number;
  /**
   * The registry and the object store disagree.
   *
   * Availability said READY but the object is absent, or the object was served
   * and is not a valid tile for this address/revision. Neither is an ordinary
   * cache miss, and treating them as one produces exactly the sort of confusing
   * production failure where a tile is permanently advertised and permanently
   * unusable. The handler is expected to invalidate the cached READY observation
   * and force an authoritative refresh/reconciliation.
   */
  onReadyInconsistency?: (report: ReadyInconsistencyReport) => void;
}

export type ReadyInconsistencyKind =
  /** Availability said READY; the immutable object 404ed. */
  | "object-missing"
  /** The object was served but is not a usable tile (schema/address/revision). */
  | "object-corrupt";

export interface ReadyInconsistencyReport {
  address: SemanticTileAddress;
  kind: SemanticTileKind;
  inconsistency: ReadyInconsistencyKind;
  /** Registry state observed immediately before the request was issued. */
  observedState: WorldTileState;
  detail: string;
}

/** Shared bounded fetch/decode/LRU engine for RoadGraph and BuildingGraph. */
export class SemanticTileStreamer<T> {
  private readonly resident = new Map<string, ResidentTile<T>>();
  private readonly pending = new Map<string, AbortController>();
  private readonly active = new Set<string>();
  private readonly failedUntil = new Map<string, number>();
  /** Per-address absent-observation count, driving lazy retry backoff. */
  private readonly lazyAttempts = new Map<string, number>();
  private lazyMisses = 0;
  /** Wanted addresses skipped this update because the registry says not-ready. */
  private stateSuppressed = 0;
  /** Registry said READY but the object store disagreed. */
  private readyInconsistencies = 0;
  private corruptObjects = 0;
  private readonly wanted = new Map<string, { address: SemanticTileAddress; priority: number }>();
  private readonly activationQueue = new Map<string, SemanticTileEnvelope<T>>();
  private failed = 0;
  private bytes = 0;
  private evictions = 0;
  private destroyed = false;
  private fetchedBytes = 0;
  private readonly lifecycle: SemanticTileStreamerLifecycleTelemetry = {
    fetch: createPhaseTelemetry(),
    decode: createPhaseTelemetry(),
    adapt: createPhaseTelemetry(),
    activation: createPhaseTelemetry(),
    deactivation: createPhaseTelemetry()
  };
  private expectedTiles = 0;
  private resolvedTiles = 0;
  private missingTiles = 0;
  private negativeCachedTiles = 0;
  private targetRadiusMeters = 0;
  private actualResidentRadiusMeters = 0;
  private lastPrimaryPosition?: SemanticStreamPosition;

  constructor(private readonly options: SemanticTileStreamerOptions<T>) {}

  private now(): number {
    return (this.options.now ?? performance.now.bind(performance))();
  }

  /** Constant-time hot-path counters; unlike `stats`, this does not scan resident features. */
  get queueDepth(): SemanticTileQueueDepth {
    return {
      pending: this.pending.size,
      activationPending: this.activationQueue.size
    };
  }

  /** Constant-time cumulative attribution; callers receive a snapshot copy. */
  get lifecycleTelemetry(): SemanticTileStreamerLifecycleTelemetry {
    return {
      fetch: { ...this.lifecycle.fetch },
      decode: { ...this.lifecycle.decode },
      adapt: { ...this.lifecycle.adapt },
      activation: { ...this.lifecycle.activation },
      deactivation: { ...this.lifecycle.deactivation }
    };
  }

  get stats(): SemanticTileStreamerStats {
    let features = 0;
    for (const tile of this.resident.values()) features += tile.envelope.features.length;
    return {
      active: this.active.size,
      loaded: this.resident.size,
      pending: this.pending.size,
      failed: this.failed,
      features,
      bytes: this.bytes,
      evictions: this.evictions,
      activationPending: this.activationQueue.size,
      fetchedBytes: this.fetchedBytes,
      fetchLastMs: this.lifecycle.fetch.lastMs,
      fetchMaxMs: this.lifecycle.fetch.maxMs,
      decodeLastMs: this.lifecycle.decode.lastMs,
      decodeMaxMs: this.lifecycle.decode.maxMs,
      activationLastMs: this.lifecycle.activation.lastMs,
      activationMaxMs: this.lifecycle.activation.maxMs,
      expectedTiles: this.expectedTiles,
      resolvedTiles: this.resolvedTiles,
      missingTiles: this.missingTiles,
      negativeCachedTiles: this.negativeCachedTiles,
      targetRadiusMeters: this.targetRadiusMeters,
      actualResidentRadiusMeters: this.actualResidentRadiusMeters,
      lazyMisses: this.lazyMisses,
      lazyPending: this.lazyAttempts.size,
      stateSuppressed: this.stateSuppressed,
      readyInconsistencies: this.readyInconsistencies,
      corruptObjects: this.corruptObjects
    };
  }

  get activeTileUrls(): readonly string[] {
    return [...this.active]
      .map((key) => this.resident.get(key)?.envelope.address)
      .filter((address): address is SemanticTileAddress => address !== undefined)
      .map((address) => semanticTileUrl(this.options.endpoint, address));
  }

  get activeTiles(): readonly SemanticTileEnvelope<T>[] {
    return [...this.active]
      .map((key) => this.resident.get(key)?.envelope)
      .filter((tile): tile is SemanticTileEnvelope<T> => tile !== undefined);
  }

  update(
    positions: readonly SemanticStreamPosition[],
    groundMetresPerPixel: number,
    radius = 1
  ): void {
    if (this.destroyed || positions.length === 0) return;
    const levels = [...this.options.availableLevels].sort((a, b) => a - b);
    if (levels.length === 0) return;
    this.wanted.clear();
    this.lastPrimaryPosition = positions[0];
    this.targetRadiusMeters = Math.max(0, positions[0]?.radiusMeters ?? 0);
    const indexed = this.options.indexedAddresses;
    // Presence means the manifest is authoritative even when the exact set is
    // empty (for example a hydro-only regional pack with no road layer). Only
    // old manifests that omit the index entirely use legacy address probing.
    if (indexed) {
      positions.forEach((position, index) => {
        const radiusMeters = Math.max(0, position.radiusMeters ?? 0);
        for (const address of indexed) {
          if (
            !semanticTileIntersectsRadius(
              address,
              position.latitude,
              position.longitude,
              radiusMeters
            )
          )
            continue;
          const key = semanticTileKey(address);
          const priority =
            (position.priority ?? index) +
            semanticTileCenterDistanceMeters(address, position.latitude, position.longitude) /
              1_000_000;
          const previous = this.wanted.get(key);
          if (!previous || priority < previous.priority) {
            this.wanted.set(key, { address, priority });
          }
        }
      });
    } else {
      positions.forEach((position, index) => {
        const positionRadius = Math.max(0, Math.floor(position.radius ?? radius));
        for (const [levelIndex, level] of levels.entries()) {
          const center = webMercatorTileFor(position.latitude, position.longitude, level);
          // Legacy manifests have no leaf index. Probe every advertised level so
          // sparse parents and subdivided dense tiles can still coexist.
          const levelRadius =
            levelIndex === 0 || groundMetresPerPixel < 100
              ? positionRadius
              : Math.min(positionRadius, 0);
          for (const address of neighboringTiles(center, levelRadius)) {
            const key = semanticTileKey(address);
            const priority =
              (position.priority ?? index) +
              levelIndex * 0.01 +
              Math.hypot(address.x - center.x, address.y - center.y);
            const previous = this.wanted.get(key);
            if (!previous || priority < previous.priority) {
              this.wanted.set(key, { address, priority });
            }
          }
        }
      });
    }

    for (const key of [...this.active]) {
      if (this.wanted.has(key)) continue;
      const tile = this.resident.get(key);
      const started = this.now();
      try {
        this.active.delete(key);
        if (tile) this.options.onDeactivate?.(tile.envelope);
      } finally {
        this.recordPhase("deactivation", started);
      }
    }
    for (const key of [...this.activationQueue.keys()]) {
      if (!this.wanted.has(key)) this.activationQueue.delete(key);
    }
    this.stateSuppressed = 0;
    for (const [key, wanted] of this.wanted) {
      const tile = this.resident.get(key);
      if (tile) {
        tile.lastTouched = this.now();
        this.enqueueActivation(key, tile.envelope);
      } else if (!this.pending.has(key) && (this.failedUntil.get(key) ?? 0) <= this.now()) {
        if (!this.mayRequestObject(wanted.address)) {
          this.stateSuppressed += 1;
          continue;
        }
        void this.pump(wanted.address, wanted.priority);
      }
    }
    this.drainActivationQueue();
    this.refreshCoverageStats();
    this.evict();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const key of [...this.active]) {
      const tile = this.resident.get(key);
      const started = this.now();
      try {
        if (tile) this.options.onDeactivate?.(tile.envelope);
      } finally {
        this.recordPhase("deactivation", started);
      }
    }
    this.active.clear();
    this.activationQueue.clear();
    this.resident.clear();
    this.failedUntil.clear();
    this.lazyAttempts.clear();
    this.bytes = 0;
  }

  private async pump(address: SemanticTileAddress, priority: number): Promise<void> {
    const limit = this.options.maximumConcurrentRequests ?? 6;
    if (this.pending.size >= limit) {
      const ordered = [...this.wanted.values()].sort((a, b) => a.priority - b.priority);
      if (
        !ordered.some(
          (item, index) =>
            index < limit &&
            item.address.z === address.z &&
            item.address.x === address.x &&
            item.address.y === address.y
        )
      )
        return;
    }
    void priority;
    const key = semanticTileKey(address);
    const controller = new AbortController();
    this.pending.set(key, controller);
    // Captured before the request so a state change mid-flight cannot make a
    // genuine inconsistency look like an ordinary miss.
    const observedState = this.options.tileState?.(address) ?? "UNKNOWN";
    let served = false;
    let fetchStarted: number | undefined;
    let fetchRecorded = false;
    const recordFetch = () => {
      if (fetchRecorded || fetchStarted === undefined) return;
      fetchRecorded = true;
      this.recordPhase("fetch", fetchStarted);
    };
    try {
      fetchStarted = this.now();
      const tileUrl = semanticTileUrl(this.options.endpoint, address);
      const response = await (this.options.fetchImpl ?? fetch)(tileUrl, {
        signal: controller.signal
      });
      if (!response.ok) {
        recordFetch();
        if (response.status === 404) {
          if (observedState === "READY") {
            // The registry advertises a tile the object store does not have.
            this.reportInconsistency(
              key,
              address,
              "object-missing",
              observedState,
              "404 for a READY tile"
            );
          } else {
            this.noteAbsent(key, address);
          }
        } else {
          this.failed += 1;
          this.failedUntil.set(key, this.now() + 10_000);
        }
        return;
      }
      served = true;
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/html")) {
        // SPA development servers commonly return index.html with status 200 for
        // unknown static paths, including binary `.jlst` requests. Treat that
        // fallback exactly like an absent sparse-region tile.
        recordFetch();
        this.noteAbsent(key, address);
        return;
      }
      const buffer = await response.arrayBuffer();
      recordFetch();
      this.fetchedBytes += buffer.byteLength;
      const decodeStarted = this.now();
      let envelope: SemanticTileEnvelope<T>;
      try {
        envelope =
          this.options.endpoint.format === "json"
            ? (JSON.parse(new TextDecoder().decode(buffer)) as SemanticTileEnvelope<T>)
            : SemanticTileCodec.decode<T>(buffer, this.options.kind);
      } finally {
        this.recordPhase("decode", decodeStarted);
      }
      if (envelope.overtureRelease !== this.options.overtureRelease) {
        throw new Error(
          `Semantic tile ${key} is release ${envelope.overtureRelease}; ` +
            `manifest is ${this.options.overtureRelease}.`
        );
      }
      if (semanticTileKey(envelope.address) !== key) {
        throw new Error(`Semantic tile address mismatch for ${key}.`);
      }
      let adapted = envelope;
      if (this.options.adaptEnvelope) {
        const adaptStarted = this.now();
        try {
          adapted = { ...envelope, features: this.options.adaptEnvelope(envelope) };
        } finally {
          this.recordPhase("adapt", adaptStarted);
        }
      }
      const validated = this.options.validateFeature
        ? adapted.features.filter(this.options.validateFeature)
        : adapted.features;
      const residentEnvelope =
        validated.length === adapted.features.length
          ? adapted
          : { ...adapted, features: validated };
      this.resident.set(key, {
        envelope: residentEnvelope,
        lastTouched: this.now(),
        bytes: buffer.byteLength
      });
      // A lazily compiled tile that has now arrived must not carry its old
      // backoff, or a later eviction and re-request would wait needlessly.
      this.lazyAttempts.delete(key);
      this.failedUntil.delete(key);
      this.bytes += buffer.byteLength;
      if (this.wanted.has(key)) this.enqueueActivation(key, residentEnvelope);
      this.evict();
    } catch (error) {
      recordFetch();
      if (!controller.signal.aborted) {
        this.failed += 1;
        if (served) {
          // Bytes were served but are not a usable tile for this address and
          // revision. The published object is corrupt, which is a repair problem,
          // not something a longer backoff will resolve.
          this.reportInconsistency(
            key,
            address,
            "object-corrupt",
            observedState,
            error instanceof Error ? error.message : String(error)
          );
        } else {
          this.failedUntil.set(key, this.now() + 10_000);
        }
        console.warn(`Unable to load ${this.options.kind} semantic tile ${key}.`, error);
      }
    } finally {
      this.pending.delete(key);
    }
  }

  /**
   * Record a registry/object-store disagreement.
   *
   * The address is parked on a long backoff rather than a short one, because the
   * fix is server-side repair: the handler invalidates the cached READY and asks
   * for authoritative state, and hammering the object endpoint meanwhile would
   * achieve nothing.
   */
  private reportInconsistency(
    key: string,
    address: SemanticTileAddress,
    inconsistency: ReadyInconsistencyKind,
    observedState: WorldTileState,
    detail: string
  ): void {
    this.readyInconsistencies += 1;
    if (inconsistency === "object-corrupt") this.corruptObjects += 1;
    this.failedUntil.set(
      key,
      this.now() + Math.max(this.options.lazyRetryMaximumMs ?? 60_000, 30_000)
    );
    this.options.onReadyInconsistency?.({
      address,
      kind: this.options.kind,
      inconsistency,
      observedState,
      detail
    });
  }

  /**
   * Whether it is worth asking object storage for these bytes right now.
   *
   * With an availability oracle attached, a tile the registry knows is not yet
   * compiled is never requested: repeatedly probing the CDN for an object that
   * provably does not exist is pure waste and, at CDN scale, a self-inflicted
   * request storm. `READY` and `UNKNOWN` both permit a fetch — `UNKNOWN` because
   * an unasked or expired entry must not block progress, which also keeps this
   * safe if the availability endpoint is down.
   */
  private mayRequestObject(address: SemanticTileAddress): boolean {
    const read = this.options.tileState;
    if (!read) return true;
    const state = read(address);
    if (state === "READY" || state === "UNKNOWN") return true;
    if (isTerminalFailure(state)) return false;
    // MISSING / QUEUED / BUILDING / FAILED_RETRYABLE: the availability endpoint
    // reports progress, so do not touch the object endpoint.
    return false;
  }

  /**
   * A tile the origin does not currently serve.
   *
   * Under `indexed-static` the manifest is authoritative, so absence is
   * permanent and negative-cached forever — unchanged from Phase 4.4.
   *
   * Under `global-addressable` absence only means "not compiled yet", so the
   * address is retried with exponential backoff. The backoff is what keeps this
   * from becoming a per-frame retry storm: it never gives up, but the interval
   * grows to `lazyRetryMaximumMs`, and a warm request is signalled once so the
   * server can start compiling.
   */
  private noteAbsent(key: string, address: SemanticTileAddress): void {
    if ((this.options.coverageMode ?? "indexed-static") === "indexed-static") {
      this.failedUntil.set(key, Number.POSITIVE_INFINITY);
      return;
    }
    const attempts = (this.lazyAttempts.get(key) ?? 0) + 1;
    this.lazyAttempts.set(key, attempts);
    const base = Math.max(250, this.options.lazyRetryBaseMs ?? 4_000);
    const ceiling = Math.max(base, this.options.lazyRetryMaximumMs ?? 60_000);
    const delay = Math.min(ceiling, base * 2 ** (attempts - 1));
    this.failedUntil.set(key, this.now() + delay);
    this.lazyMisses += 1;
    if (attempts === 1) this.options.onLazyMiss?.(address);
  }

  private enqueueActivation(key: string, envelope: SemanticTileEnvelope<T>): void {
    if (!this.active.has(key)) this.activationQueue.set(key, envelope);
  }

  private refreshCoverageStats(): void {
    this.expectedTiles = this.wanted.size;
    this.resolvedTiles = 0;
    this.negativeCachedTiles = 0;
    this.actualResidentRadiusMeters = 0;
    for (const [key, wanted] of this.wanted) {
      if (this.resident.has(key)) {
        this.resolvedTiles += 1;
        const primary = this.lastPrimaryPosition;
        if (primary) {
          this.actualResidentRadiusMeters = Math.max(
            this.actualResidentRadiusMeters,
            semanticTileCenterDistanceMeters(wanted.address, primary.latitude, primary.longitude)
          );
        }
      }
      if ((this.failedUntil.get(key) ?? 0) === Number.POSITIVE_INFINITY) {
        this.negativeCachedTiles += 1;
      }
    }
    this.missingTiles = Math.max(0, this.expectedTiles - this.resolvedTiles);
  }

  private drainActivationQueue(): void {
    const maximum = Math.max(1, this.options.maximumActivationsPerUpdate ?? 1);
    let admitted = 0;
    for (const [key, envelope] of this.activationQueue) {
      if (admitted >= maximum) break;
      this.activationQueue.delete(key);
      if (!this.wanted.has(key) || this.active.has(key)) continue;
      const started = this.now();
      try {
        this.active.add(key);
        this.options.onActivate?.(envelope);
      } finally {
        this.recordPhase("activation", started);
      }
      admitted += 1;
    }
  }

  private recordPhase(phase: SemanticTilePhase, startedAt: number): void {
    const elapsed = Math.max(0, this.now() - startedAt);
    const telemetry = this.lifecycle[phase];
    telemetry.count += 1;
    telemetry.lastMs = elapsed;
    telemetry.totalMs += elapsed;
    telemetry.maxMs = Math.max(telemetry.maxMs, elapsed);
  }

  private evict(): void {
    const maximum = this.options.maximumResidentTiles ?? 96;
    if (this.resident.size <= maximum) return;
    const candidates = [...this.resident.entries()]
      .filter(([key]) => !this.active.has(key) && !this.wanted.has(key))
      .sort(([, left], [, right]) => left.lastTouched - right.lastTouched);
    while (this.resident.size > maximum && candidates.length > 0) {
      const [key, tile] = candidates.shift()!;
      this.resident.delete(key);
      this.bytes -= tile.bytes;
      this.evictions += 1;
    }
  }
}
