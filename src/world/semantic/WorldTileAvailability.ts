import {
  semanticTileKey,
  type SemanticAvailabilityEndpoint,
  type SemanticTileAddress,
  type SemanticTileKind
} from "./SemanticWorld";
import {
  effectiveState,
  isTerminalFailure,
  isWorldTileState,
  type WorldTileState,
  type WorldTileStateRecord
} from "./WorldTileState";

export interface WorldTileQuery {
  kind: SemanticTileKind;
  address: SemanticTileAddress;
}

export interface WorldTileAvailabilityStats {
  /** Batched requests issued, not tiles asked about. */
  requests: number;
  batches: number;
  addressesQueried: number;
  cacheHits: number;
  cacheMisses: number;
  failures: number;
  /** Cached observations dropped because the object store contradicted them. */
  invalidations: number;
  /** READY observations the object store could not honour. 0 when healthy. */
  readyInconsistencies: number;
  lastLatencyMs: number;
  maxLatencyMs: number;
  cachedEntries: number;
  ready: number;
  missing: number;
  queued: number;
  building: number;
  failed: number;
  unsupported: number;
}

export interface WorldTileAvailabilityOptions {
  endpoint: SemanticAvailabilityEndpoint;
  worldRevision: string;
  fetchImpl?: typeof fetch;
  /** How long a READY answer stays trusted. READY is immutable per revision. */
  readyTtlMs?: number;
  /** How long a not-yet-compiled answer stays trusted before re-asking. */
  pendingTtlMs?: number;
  /** Ceiling on locally cached entries so a long flight cannot grow this map. */
  maximumEntries?: number;
  now?: () => number;
}

interface CacheEntry {
  record: WorldTileStateRecord;
  expiresAt: number;
  touchedAt: number;
}

/**
 * Batch tile-state lookup with a bounded local cache.
 *
 * Two rules drive the design. One request may ask about many addresses but never
 * more than the manifest's `maximumBatch`, so a malformed route cannot ask about
 * half the planet in one call. And answers are cached with state-dependent TTLs,
 * so the client is not permitted to re-ask every frame — `READY` is immutable
 * within a revision and is therefore cached long, while `MISSING`/`BUILDING`
 * expire quickly because they are expected to change.
 */
export class WorldTileAvailability {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private requests = 0;
  private batches = 0;
  private addressesQueried = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private failures = 0;
  private lastLatencyMs = 0;
  private maxLatencyMs = 0;
  private invalidations = 0;
  private readyInconsistencies = 0;
  private destroyed = false;

  constructor(private readonly options: WorldTileAvailabilityOptions) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private cacheKey(query: WorldTileQuery): string {
    return `${query.kind}:${semanticTileKey(query.address)}`;
  }

  private ttlFor(state: WorldTileState): number {
    if (state === "READY") return this.options.readyTtlMs ?? 600_000;
    if (isTerminalFailure(state)) return 3_600_000;
    return this.options.pendingTtlMs ?? 15_000;
  }

  /** Locally known state, or UNKNOWN when we have never asked or it expired. */
  peek(query: WorldTileQuery): WorldTileState {
    const entry = this.cache.get(this.cacheKey(query));
    if (!entry) return "UNKNOWN";
    const now = this.now;
    if (entry.expiresAt <= now) return "UNKNOWN";
    return effectiveState(entry.record, now);
  }

  peekRecord(query: WorldTileQuery): WorldTileStateRecord | undefined {
    const entry = this.cache.get(this.cacheKey(query));
    if (!entry || entry.expiresAt <= this.now) return undefined;
    return entry.record;
  }

  /**
   * Resolve state for many addresses, consulting the network only for entries
   * that are absent or expired. Returns the state for every requested query so
   * callers never have to merge cache and response themselves.
   */
  async resolve(queries: readonly WorldTileQuery[]): Promise<Map<string, WorldTileState>> {
    const result = new Map<string, WorldTileState>();
    if (this.destroyed) {
      for (const query of queries) result.set(this.cacheKey(query), "UNKNOWN");
      return result;
    }

    const stale: WorldTileQuery[] = [];
    const seen = new Set<string>();
    for (const query of queries) {
      const key = this.cacheKey(query);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = this.cache.get(key);
      const now = this.now;
      if (entry && entry.expiresAt > now) {
        this.cacheHits += 1;
        entry.touchedAt = now;
        result.set(key, effectiveState(entry.record, now));
      } else {
        this.cacheMisses += 1;
        stale.push(query);
      }
    }

    if (stale.length > 0) {
      const limit = Math.max(1, Math.floor(this.options.endpoint.maximumBatch));
      const chunks: WorldTileQuery[][] = [];
      for (let index = 0; index < stale.length; index += limit) {
        chunks.push(stale.slice(index, index + limit));
      }
      // Sequential rather than parallel: the point of batching is to hold the
      // request count down, and firing every chunk at once would defeat that.
      for (const chunk of chunks) await this.fetchBatch(chunk);
      for (const query of stale) {
        const key = this.cacheKey(query);
        const entry = this.cache.get(key);
        result.set(key, entry ? effectiveState(entry.record, this.now) : "UNKNOWN");
      }
    }

    this.trim();
    return result;
  }

  private async fetchBatch(chunk: readonly WorldTileQuery[]): Promise<void> {
    const signature = chunk.map((query) => this.cacheKey(query)).join(",");
    const existing = this.inFlight.get(signature);
    if (existing) return existing;

    const task = (async () => {
      const started = this.now;
      this.requests += 1;
      this.batches += 1;
      this.addressesQueried += chunk.length;
      try {
        const response = await (this.options.fetchImpl ?? fetch)(this.options.endpoint.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            worldRevision: this.options.worldRevision,
            tiles: chunk.map((query) => ({
              kind: query.kind,
              z: query.address.z,
              x: query.address.x,
              y: query.address.y
            }))
          })
        });
        if (!response.ok) {
          this.failures += 1;
          return;
        }
        const payload = (await response.json()) as {
          worldRevision?: string;
          tiles?: readonly {
            kind?: string;
            z?: number;
            x?: number;
            y?: number;
            state?: string;
            digest?: string;
            bytes?: number;
            leaseUntil?: number;
            attempts?: number;
          }[];
        };
        // A response for a different revision is not an answer to this question.
        // Silently accepting it would mix releases under one revision.
        if (payload.worldRevision && payload.worldRevision !== this.options.worldRevision) {
          this.failures += 1;
          return;
        }
        for (const tile of payload.tiles ?? []) {
          if (
            typeof tile.kind !== "string" ||
            typeof tile.z !== "number" ||
            typeof tile.x !== "number" ||
            typeof tile.y !== "number" ||
            !isWorldTileState(tile.state)
          ) {
            continue;
          }
          const key = `${tile.kind}:${tile.z}/${tile.x}/${tile.y}`;
          const record: WorldTileStateRecord = {
            state: tile.state,
            digest: tile.digest,
            bytes: tile.bytes,
            leaseUntil: tile.leaseUntil,
            attempts: tile.attempts
          };
          const now = this.now;
          this.cache.set(key, {
            record,
            expiresAt: now + this.ttlFor(tile.state),
            touchedAt: now
          });
        }
        this.lastLatencyMs = this.now - started;
        this.maxLatencyMs = Math.max(this.maxLatencyMs, this.lastLatencyMs);
      } catch {
        this.failures += 1;
      } finally {
        this.inFlight.delete(signature);
      }
    })();

    this.inFlight.set(signature, task);
    return task;
  }

  /**
   * Drop a cached observation so the next `resolve` re-asks authoritatively.
   *
   * Used when the object store contradicts a cached READY. Without this, the long
   * READY TTL — correct for an immutable tile — would keep serving the very
   * observation that just proved wrong.
   */
  invalidate(query: WorldTileQuery): void {
    if (this.cache.delete(this.cacheKey(query))) this.invalidations += 1;
  }

  /**
   * Handle a registry/object-store disagreement reported by the streamer.
   *
   * Invalidates the stale observation and re-resolves immediately, so the caller
   * learns the authoritative state (which may legitimately be MISSING again if
   * the object was lost and needs rebuilding).
   */
  async reconcileInconsistency(query: WorldTileQuery): Promise<WorldTileState> {
    this.readyInconsistencies += 1;
    this.invalidate(query);
    const resolved = await this.resolve([query]);
    return resolved.get(this.cacheKey(query)) ?? "UNKNOWN";
  }

  /** Record a locally observed transition, e.g. a successful tile fetch. */
  note(query: WorldTileQuery, state: WorldTileState): void {
    const now = this.now;
    this.cache.set(this.cacheKey(query), {
      record: { state },
      expiresAt: now + this.ttlFor(state),
      touchedAt: now
    });
    this.trim();
  }

  private trim(): void {
    const maximum = Math.max(64, this.options.maximumEntries ?? 4096);
    if (this.cache.size <= maximum) return;
    const ordered = [...this.cache.entries()].sort(
      ([, left], [, right]) => left.touchedAt - right.touchedAt
    );
    while (this.cache.size > maximum && ordered.length > 0) {
      const [key] = ordered.shift()!;
      this.cache.delete(key);
    }
  }

  get stats(): WorldTileAvailabilityStats {
    let ready = 0;
    let missing = 0;
    let queued = 0;
    let building = 0;
    let failed = 0;
    let unsupported = 0;
    const now = this.now;
    for (const entry of this.cache.values()) {
      switch (effectiveState(entry.record, now)) {
        case "READY":
          ready += 1;
          break;
        case "MISSING":
          missing += 1;
          break;
        case "QUEUED":
          queued += 1;
          break;
        case "BUILDING":
          building += 1;
          break;
        case "FAILED_RETRYABLE":
        case "FAILED_PERMANENT":
          failed += 1;
          break;
        case "UNSUPPORTED":
          unsupported += 1;
          break;
        default:
          break;
      }
    }
    return {
      requests: this.requests,
      batches: this.batches,
      addressesQueried: this.addressesQueried,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      failures: this.failures,
      invalidations: this.invalidations,
      readyInconsistencies: this.readyInconsistencies,
      lastLatencyMs: this.lastLatencyMs,
      maxLatencyMs: this.maxLatencyMs,
      cachedEntries: this.cache.size,
      ready,
      missing,
      queued,
      building,
      failed,
      unsupported
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.cache.clear();
    this.inFlight.clear();
  }
}
