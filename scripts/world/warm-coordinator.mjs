/**
 * WorldWarmCoordinator — turns "the aircraft will need these tiles" into at most
 * one build per tile, under hard quotas.
 *
 * Everything here exists to prevent two failure modes:
 *
 *   1. A build storm. 100 players requesting Heathrow must compile Heathrow once,
 *      so claiming is a compare-and-set and already-claimed tiles are counted as
 *      deduplicated rather than re-enqueued.
 *   2. An accidental planet build. A malformed route must not enqueue half of
 *      Earth, so requests are capped per call, per session, and by geographic
 *      extent before any work is claimed.
 *
 * Publication order is fixed and never shortcut:
 *   QUEUED -> BUILDING -> compile -> validate -> digest -> put -> verify -> READY
 * A failure at any step leaves the tile retryable or permanently failed, never
 * READY.
 */
import { randomUUID } from "node:crypto";
import console from "node:console";

import { semanticTileBoundsFor } from "./tile-address.mjs";
import {
  effectiveState,
  isClaimed,
  isTerminalFailure,
  tileStateKey
} from "./tile-state.mjs";

export const DEFAULT_QUOTAS = Object.freeze({
  /** Addresses accepted in one warm request. */
  maximumAddressesPerRequest: 256,
  /** Builds one session may have outstanding, so one client cannot monopolise. */
  maximumQueuedPerSession: 64,
  /** Degrees of longitude/latitude one request may span. Mirrors the compiler's
   *  12x12 accidental-global-build protection. */
  maximumRequestSpanDegrees: 12,
  /** Concurrent compilations. */
  maximumConcurrentBuilds: 4,
  maximumAttempts: 3,
  leaseMs: 120_000,
  /** Upper bound on one compiled object, so a pathological tile cannot be published. */
  maximumTileBytes: 8 * 1024 * 1024
});

export class WarmQuotaError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "WarmQuotaError";
    this.detail = detail;
  }
}

function tileObjectKey({ worldRevision, kind, z, x, y }) {
  return `semantic/revisions/${worldRevision}/${kind}/${z}/${x}/${y}.jlst`;
}

export class WorldWarmCoordinator {
  /**
   * @param {{
   *   worldRevision: string,
   *   supportedLevels: readonly number[],
   *   stateStore: object,
   *   objectStore: object,
   *   compile: (descriptor: object) => Promise<{ bytes: Uint8Array, report?: object }>,
   *   validate?: (bytes: Uint8Array, descriptor: object) => void,
   *   quotas?: object,
   *   now?: () => number,
   *   logger?: { warn: Function }
   * }} options
   */
  constructor({
    worldRevision,
    revision,
    supportedLevels,
    stateStore,
    objectStore,
    compile,
    validate,
    quotas = {},
    now = () => Date.now(),
    logger = console
  }) {
    if (!worldRevision || worldRevision === "latest") {
      throw new Error("WorldWarmCoordinator requires a concrete immutable worldRevision.");
    }
    if (!Array.isArray(supportedLevels) || supportedLevels.length === 0) {
      throw new Error("WorldWarmCoordinator requires supportedLevels.");
    }
    if (typeof compile !== "function") {
      throw new Error("WorldWarmCoordinator requires a compile function.");
    }
    this.worldRevision = worldRevision;
    /**
     * Optional revision lifecycle. When supplied, a CACHE_ONLY or RETIRED
     * revision refuses to compile: its READY tiles keep serving, but new areas
     * cannot be materialised because the pinned raw source no longer exists.
     */
    this.revision = revision ?? null;
    this.supportedLevels = new Set(supportedLevels);
    this.stateStore = stateStore;
    this.objectStore = objectStore;
    this.compile = compile;
    this.validate = validate;
    this.quotas = { ...DEFAULT_QUOTAS, ...quotas };
    this.now = now;
    this.logger = logger;

    /** buildId -> descriptor, for in-flight builds. */
    this.inFlight = new Map();
    this.queue = [];
    this.deadLetter = [];
    this.sessionQueued = new Map();
    this.metrics = {
      requests: 0,
      addressesRequested: 0,
      addressesAccepted: 0,
      addressesRejected: 0,
      buildsEnqueued: 0,
      buildsDeduplicated: 0,
      buildsStarted: 0,
      buildsSucceeded: 0,
      buildsFailed: 0,
      publishFailures: 0,
      validationFailures: 0,
      quotaRejections: 0,
      alreadyReady: 0,
      revisionNotBuildable: 0
    };
  }

  /** Address sanity, independent of any quota. */
  #classify(descriptor) {
    const { kind, z, x, y } = descriptor;
    if (!kind || typeof kind !== "string") return { ok: false, reason: "invalid-kind" };
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) {
      return { ok: false, reason: "invalid-address" };
    }
    if (!this.supportedLevels.has(z)) return { ok: false, reason: "unsupported-level" };
    const scale = 2 ** z;
    if (y < 0 || y >= scale) return { ok: false, reason: "y-out-of-range" };
    // x wraps at the date line; y does not, because Mercator has no pole wrap.
    if (x < 0 || x >= scale) return { ok: false, reason: "x-out-of-range" };
    return { ok: true };
  }

  /**
   * Geographic extent guard. Computed from the requested addresses themselves so
   * a caller cannot smuggle a continent past it by sending many small tiles.
   */
  #assertBoundedExtent(descriptors) {
    if (descriptors.length === 0) return;
    let west = 180;
    let east = -180;
    let south = 90;
    let north = -90;
    for (const descriptor of descriptors) {
      const bounds = semanticTileBoundsFor(descriptor);
      west = Math.min(west, bounds.west);
      east = Math.max(east, bounds.east);
      south = Math.min(south, bounds.south);
      north = Math.max(north, bounds.north);
    }
    const spanLon = east - west;
    const spanLat = north - south;
    const limit = this.quotas.maximumRequestSpanDegrees;
    if (spanLon > limit || spanLat > limit) {
      this.metrics.quotaRejections += 1;
      throw new WarmQuotaError(
        `Warm request spans ${spanLon.toFixed(2)}x${spanLat.toFixed(2)} degrees; ` +
          `one request is capped at ${limit}x${limit} degrees. Split it into regional batches.`,
        { spanLon, spanLat, limit }
      );
    }
  }

  /**
   * Accept a warm request. Returns a per-address disposition so a caller can see
   * exactly what was enqueued, what was already in flight and what was refused.
   */
  async requestWarm({ tiles, sessionId = "anonymous", reason = "unspecified", priority = 2 }) {
    this.metrics.requests += 1;
    const requested = Array.isArray(tiles) ? tiles : [];
    this.metrics.addressesRequested += requested.length;

    if (requested.length > this.quotas.maximumAddressesPerRequest) {
      this.metrics.quotaRejections += 1;
      throw new WarmQuotaError(
        `Warm request carries ${requested.length} addresses; the cap is ` +
          `${this.quotas.maximumAddressesPerRequest}.`,
        { requested: requested.length, limit: this.quotas.maximumAddressesPerRequest }
      );
    }

    // Deduplicate before anything else, so a repeated address cannot consume
    // quota twice or produce two claims.
    const unique = new Map();
    const dispositions = [];
    for (const tile of requested) {
      const descriptor = {
        worldRevision: this.worldRevision,
        kind: tile.kind,
        z: tile.z,
        x: tile.x,
        y: tile.y
      };
      const classification = this.#classify(descriptor);
      if (!classification.ok) {
        this.metrics.addressesRejected += 1;
        dispositions.push({ ...descriptor, disposition: classification.reason });
        // An address that can never be compiled is recorded so the client stops
        // asking, rather than being silently dropped.
        if (classification.reason === "unsupported-level") {
          await this.stateStore.markUnsupported(descriptor, { reason: classification.reason });
        }
        continue;
      }
      unique.set(tileStateKey(descriptor), descriptor);
    }

    const descriptors = [...unique.values()];
    this.#assertBoundedExtent(descriptors);

    // A CACHE_ONLY revision still serves everything already compiled, but a
    // missing tile must fall back or migrate rather than be built from whatever
    // Overture publishes today under an old revision's name.
    if (this.revision && !this.revision.mayCompile) {
      for (const descriptor of descriptors) {
        const record = await this.stateStore.get(descriptor);
        const state = effectiveState(record, this.now());
        dispositions.push({
          ...descriptor,
          disposition: state === "READY" ? "already-ready" : "revision-not-buildable",
          lifecycle: this.revision.lifecycle,
          state
        });
        if (state === "READY") this.metrics.alreadyReady += 1;
        else this.metrics.revisionNotBuildable += 1;
      }
      return { worldRevision: this.worldRevision, lifecycle: this.revision.lifecycle, tiles: dispositions };
    }

    const outstanding = this.sessionQueued.get(sessionId) ?? 0;
    let budget = Math.max(0, this.quotas.maximumQueuedPerSession - outstanding);

    for (const descriptor of descriptors) {
      const record = await this.stateStore.get(descriptor);
      const state = effectiveState(record, this.now());

      if (state === "READY") {
        this.metrics.alreadyReady += 1;
        dispositions.push({ ...descriptor, disposition: "already-ready" });
        continue;
      }
      if (isTerminalFailure(state)) {
        dispositions.push({ ...descriptor, disposition: "terminal", state });
        continue;
      }
      if (isClaimed(state)) {
        // Someone else already owns this build. This is the dedup path that keeps
        // 100 requests for one airport down to one compilation.
        this.metrics.buildsDeduplicated += 1;
        dispositions.push({ ...descriptor, disposition: "already-building", state });
        continue;
      }
      if (budget <= 0) {
        this.metrics.quotaRejections += 1;
        dispositions.push({ ...descriptor, disposition: "session-quota-exhausted" });
        continue;
      }

      const buildId = randomUUID();
      const claim = await this.stateStore.claim(descriptor, {
        buildId,
        leaseMs: this.quotas.leaseMs
      });
      if (!claim.claimed) {
        // Lost a race between the read above and the claim: still dedup, not an error.
        this.metrics.buildsDeduplicated += 1;
        dispositions.push({ ...descriptor, disposition: "already-building", state: claim.state });
        continue;
      }

      this.queue.push({ descriptor, buildId, priority, reason, sessionId });
      this.sessionQueued.set(sessionId, (this.sessionQueued.get(sessionId) ?? 0) + 1);
      this.metrics.buildsEnqueued += 1;
      this.metrics.addressesAccepted += 1;
      budget -= 1;
      dispositions.push({ ...descriptor, disposition: "queued", buildId });
    }

    // Highest priority (lowest number) first, so spawn-critical work precedes
    // a +30 minute prediction regardless of arrival order.
    this.queue.sort((a, b) => a.priority - b.priority);
    return { worldRevision: this.worldRevision, tiles: dispositions };
  }

  /** Drain the queue, honouring the concurrency cap. */
  async drain({ maximumBuilds = Infinity } = {}) {
    const results = [];
    while (this.queue.length > 0 && results.length < maximumBuilds) {
      const batch = this.queue.splice(0, this.quotas.maximumConcurrentBuilds);
      const settled = await Promise.all(batch.map((item) => this.#runBuild(item)));
      results.push(...settled);
    }
    return results;
  }

  async #runBuild({ descriptor, buildId, sessionId }) {
    this.metrics.buildsStarted += 1;
    this.inFlight.set(buildId, descriptor);
    const key = tileObjectKey(descriptor);
    const started = this.now();
    try {
      const begun = await this.stateStore.beginBuild(descriptor, {
        buildId,
        leaseMs: this.quotas.leaseMs
      });
      if (!begun.ok) {
        // Lease was stolen after expiry; abandon quietly rather than publishing
        // over whoever owns the tile now.
        return { descriptor, buildId, ok: false, reason: begun.reason ?? "lost-claim" };
      }

      const compiled = await this.compile(descriptor);
      const bytes = compiled?.bytes;
      if (!bytes || bytes.byteLength === 0) {
        throw new Error("Compiler produced no bytes.");
      }
      if (bytes.byteLength > this.quotas.maximumTileBytes) {
        throw new Error(
          `Compiled tile is ${bytes.byteLength} bytes; cap is ${this.quotas.maximumTileBytes}.`
        );
      }

      if (this.validate) {
        try {
          this.validate(bytes, descriptor);
        } catch (error) {
          this.metrics.validationFailures += 1;
          // Malformed output is a permanent failure: recompiling identical inputs
          // would produce the same malformed bytes.
          await this.stateStore.markFailed(descriptor, {
            buildId,
            error: `validation: ${error.message}`,
            permanent: true
          });
          this.metrics.buildsFailed += 1;
          return { descriptor, buildId, ok: false, reason: "validation", error: error.message };
        }
      }

      let published;
      try {
        published = await this.objectStore.put(key, bytes, {
          worldRevision: this.worldRevision,
          metadata: { kind: descriptor.kind, z: descriptor.z, x: descriptor.x, y: descriptor.y }
        });
      } catch (error) {
        this.metrics.publishFailures += 1;
        // Publication failed, so the tile must stay not-READY and be retried.
        await this.stateStore.markFailed(descriptor, { buildId, error: `publish: ${error.message}` });
        this.metrics.buildsFailed += 1;
        return { descriptor, buildId, ok: false, reason: "publish", error: error.message };
      }

      // Independent existence check after the write. Only now may the tile be
      // advertised as READY.
      const head = await this.objectStore.head(key);
      if (!head.exists || (head.digest && head.digest !== published.digest)) {
        this.metrics.publishFailures += 1;
        await this.stateStore.markFailed(descriptor, {
          buildId,
          error: "post-publish verification failed"
        });
        this.metrics.buildsFailed += 1;
        return { descriptor, buildId, ok: false, reason: "verify" };
      }

      const ready = await this.stateStore.markReady(descriptor, {
        buildId,
        digest: published.digest,
        bytes: published.bytes
      });
      if (!ready.ok) {
        return { descriptor, buildId, ok: false, reason: ready.reason };
      }

      this.metrics.buildsSucceeded += 1;
      return {
        descriptor,
        buildId,
        ok: true,
        key,
        digest: published.digest,
        bytes: published.bytes,
        durationMs: this.now() - started,
        report: compiled.report ?? null
      };
    } catch (error) {
      this.metrics.buildsFailed += 1;
      const failure = await this.stateStore.markFailed(descriptor, {
        buildId,
        error: error.message
      });
      if (failure.ok && failure.record?.state === "FAILED_PERMANENT") {
        this.deadLetter.push({ descriptor, buildId, error: error.message });
      }
      this.logger.warn?.(`Tile build failed for ${key}: ${error.message}`);
      return { descriptor, buildId, ok: false, reason: "compile", error: error.message };
    } finally {
      this.inFlight.delete(buildId);
      const outstanding = this.sessionQueued.get(sessionId) ?? 0;
      if (outstanding > 0) this.sessionQueued.set(sessionId, outstanding - 1);
    }
  }

  /**
   * Batch availability answer, shaped exactly as `WorldTileAvailability` expects.
   * This is the endpoint the client polls instead of re-probing object storage.
   */
  async describeAvailability({ tiles }) {
    const answers = [];
    for (const tile of Array.isArray(tiles) ? tiles : []) {
      const descriptor = {
        worldRevision: this.worldRevision,
        kind: tile.kind,
        z: tile.z,
        x: tile.x,
        y: tile.y
      };
      const record = await this.stateStore.get(descriptor);
      answers.push({
        kind: tile.kind,
        z: tile.z,
        x: tile.x,
        y: tile.y,
        state: effectiveState(record, this.now()),
        digest: record.digest,
        bytes: record.bytes,
        leaseUntil: record.leaseUntil,
        attempts: record.attempts
      });
    }
    return { worldRevision: this.worldRevision, tiles: answers };
  }

  get stats() {
    return {
      ...this.metrics,
      queueDepth: this.queue.length,
      inFlight: this.inFlight.size,
      deadLetter: this.deadLetter.length
    };
  }
}

export { tileObjectKey };
