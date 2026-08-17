/**
 * Server-side tile state registry.
 *
 * The transition table here MUST agree with `src/world/semantic/WorldTileState.ts`,
 * which is the client-side authority. `tests/unit/worldServerClientParity.test.ts`
 * asserts the two agree, so a change to one that forgets the other fails a test
 * rather than drifting silently.
 *
 * The critical operation is `claim`: it is a compare-and-set, so when many
 * requests want the same uncompiled tile exactly one of them acquires the build.
 */
export const WORLD_TILE_STATES = [
  "UNKNOWN",
  "MISSING",
  "QUEUED",
  "BUILDING",
  "READY",
  "FAILED_RETRYABLE",
  "FAILED_PERMANENT",
  "UNSUPPORTED"
];

export const ALLOWED_TRANSITIONS = {
  UNKNOWN: ["MISSING", "READY", "QUEUED", "UNSUPPORTED"],
  MISSING: ["QUEUED", "UNSUPPORTED", "READY"],
  QUEUED: ["BUILDING", "FAILED_RETRYABLE", "FAILED_PERMANENT", "MISSING"],
  BUILDING: ["READY", "FAILED_RETRYABLE", "FAILED_PERMANENT", "MISSING"],
  READY: ["MISSING"],
  FAILED_RETRYABLE: ["QUEUED", "FAILED_PERMANENT", "MISSING"],
  FAILED_PERMANENT: [],
  UNSUPPORTED: []
};

export function canTransition(from, to) {
  if (from === to) return true;
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal world tile transition ${from} -> ${to}.`);
  }
}

export function isCompilable(state) {
  return state === "UNKNOWN" || state === "MISSING" || state === "FAILED_RETRYABLE";
}

export function isClaimed(state) {
  return state === "QUEUED" || state === "BUILDING";
}

export function isTerminalFailure(state) {
  return state === "FAILED_PERMANENT" || state === "UNSUPPORTED";
}

/** An expired claim is retryable, so a dead worker cannot block a tile forever. */
export function effectiveState(record, nowMs) {
  if (!record) return "UNKNOWN";
  if ((record.state === "BUILDING" || record.state === "QUEUED") && record.leaseUntil !== undefined) {
    if (record.leaseUntil <= nowMs) return "FAILED_RETRYABLE";
  }
  return record.state;
}

export function tileStateKey({ worldRevision, kind, z, x, y }) {
  return `${worldRevision}|${kind}|${z}/${x}/${y}`;
}

/**
 * In-memory registry. Production would back this with DynamoDB, using a
 * conditional write for `claim`; the semantics implemented here are exactly the
 * ones a conditional write provides.
 */
export class MemoryTileStateStore {
  constructor({ now = () => Date.now(), maximumAttempts = 3 } = {}) {
    this.records = new Map();
    this.now = now;
    this.maximumAttempts = maximumAttempts;
    this.claims = 0;
    this.claimConflicts = 0;
    this.transitions = 0;
  }

  async get(descriptor) {
    const key = tileStateKey(descriptor);
    const record = this.records.get(key);
    return record ? { ...record, state: effectiveState(record, this.now()) } : { state: "UNKNOWN" };
  }

  async getMany(descriptors) {
    const out = new Map();
    for (const descriptor of descriptors) {
      out.set(tileStateKey(descriptor), await this.get(descriptor));
    }
    return out;
  }

  /** Record an observed absence. Never overwrites a claim or a terminal state. */
  async markMissing(descriptor) {
    const key = tileStateKey(descriptor);
    const current = await this.get(descriptor);
    if (isClaimed(current.state) || isTerminalFailure(current.state) || current.state === "READY") {
      return current;
    }
    const record = { ...(this.records.get(key) ?? {}), state: "MISSING" };
    this.records.set(key, record);
    return record;
  }

  /**
   * Compare-and-set claim. Returns `{ claimed: false }` when the tile is already
   * owned by a live build, which is what makes 100 simultaneous requests for one
   * airport compile it once.
   */
  async claim(descriptor, { buildId, leaseMs = 120_000 } = {}) {
    if (!buildId) throw new Error("claim requires a buildId.");
    const key = tileStateKey(descriptor);
    const now = this.now();
    const existing = this.records.get(key);
    const current = effectiveState(existing, now);

    if (!isCompilable(current)) {
      this.claimConflicts += 1;
      return { claimed: false, state: current, record: existing ?? { state: current } };
    }
    const attempts = (existing?.attempts ?? 0) + 1;
    if (attempts > this.maximumAttempts) {
      const record = {
        ...(existing ?? {}),
        state: "FAILED_PERMANENT",
        attempts,
        error: `Exceeded ${this.maximumAttempts} build attempts.`
      };
      this.records.set(key, record);
      this.transitions += 1;
      return { claimed: false, state: "FAILED_PERMANENT", record };
    }

    assertTransition(current === "UNKNOWN" ? "UNKNOWN" : current, "QUEUED");
    const record = {
      ...(existing ?? {}),
      state: "QUEUED",
      buildId,
      claimedAt: now,
      leaseUntil: now + leaseMs,
      attempts,
      error: undefined
    };
    this.records.set(key, record);
    this.claims += 1;
    this.transitions += 1;
    return { claimed: true, state: "QUEUED", record };
  }

  /** Advance a claim we own to BUILDING and extend its lease. */
  async beginBuild(descriptor, { buildId, leaseMs = 120_000 } = {}) {
    const key = tileStateKey(descriptor);
    const existing = this.records.get(key);
    if (!existing || existing.buildId !== buildId) {
      return { ok: false, reason: "not-owner", state: effectiveState(existing, this.now()) };
    }
    assertTransition(existing.state, "BUILDING");
    const now = this.now();
    const record = { ...existing, state: "BUILDING", leaseUntil: now + leaseMs };
    this.records.set(key, record);
    this.transitions += 1;
    return { ok: true, record };
  }

  /**
   * The only normal path to READY. Requires ownership and a verified digest, so
   * a build cannot advertise a tile it did not successfully publish.
   */
  async markReady(descriptor, { buildId, digest, bytes }) {
    const key = tileStateKey(descriptor);
    const existing = this.records.get(key);
    if (!existing || existing.buildId !== buildId) {
      return { ok: false, reason: "not-owner" };
    }
    if (!digest) return { ok: false, reason: "missing-digest" };
    assertTransition(existing.state, "READY");
    const record = {
      ...existing,
      state: "READY",
      digest,
      bytes,
      publishedAt: this.now(),
      leaseUntil: undefined,
      error: undefined
    };
    this.records.set(key, record);
    this.transitions += 1;
    return { ok: true, record };
  }

  async markFailed(descriptor, { buildId, error, permanent = false } = {}) {
    const key = tileStateKey(descriptor);
    const existing = this.records.get(key);
    if (existing && buildId && existing.buildId !== buildId) {
      return { ok: false, reason: "not-owner" };
    }
    const from = existing?.state ?? "UNKNOWN";
    const attempts = existing?.attempts ?? 0;
    // Exhausted retries become permanent here too, not only at claim time, so a
    // repeatedly failing tile stops consuming build capacity.
    const to =
      permanent || attempts >= this.maximumAttempts ? "FAILED_PERMANENT" : "FAILED_RETRYABLE";
    if (!canTransition(from, to)) return { ok: false, reason: `illegal ${from} -> ${to}` };
    const record = {
      ...(existing ?? {}),
      state: to,
      error: String(error ?? "unknown"),
      leaseUntil: undefined
    };
    this.records.set(key, record);
    this.transitions += 1;
    return { ok: true, record };
  }

  async markUnsupported(descriptor, { reason } = {}) {
    const key = tileStateKey(descriptor);
    const record = { ...(this.records.get(key) ?? {}), state: "UNSUPPORTED", error: reason };
    this.records.set(key, record);
    this.transitions += 1;
    return { ok: true, record };
  }

  /**
   * Reconciliation-only transition. Adopts an already-published immutable object
   * without a build, used when the registry was lost or rebuilt. Callers must
   * have verified the object first; see `reconcile.mjs`.
   */
  async adoptReady(descriptor, { digest, bytes, verifiedBy }) {
    if (!digest) throw new Error("adoptReady requires a verified digest.");
    if (!verifiedBy) throw new Error("adoptReady requires the verification provenance.");
    const key = tileStateKey(descriptor);
    const existing = this.records.get(key);
    const from = effectiveState(existing, this.now());
    if (from === "READY") return { ok: true, record: existing, alreadyReady: true };
    // UNKNOWN/MISSING -> READY is legal precisely so a restored registry can
    // re-adopt existing objects rather than recompiling the planet.
    if (!canTransition(from, "READY")) {
      return { ok: false, reason: `illegal ${from} -> READY` };
    }
    const record = {
      ...(existing ?? {}),
      state: "READY",
      digest,
      bytes,
      publishedAt: existing?.publishedAt ?? this.now(),
      reconciledAt: this.now(),
      reconciledBy: verifiedBy,
      leaseUntil: undefined,
      error: undefined
    };
    this.records.set(key, record);
    this.transitions += 1;
    return { ok: true, record };
  }

  /** Snapshot for telemetry and tests. Never used on a hot path. */
  async summary() {
    const counts = Object.fromEntries(WORLD_TILE_STATES.map((state) => [state, 0]));
    const now = this.now();
    for (const record of this.records.values()) {
      counts[effectiveState(record, now)] += 1;
    }
    return {
      counts,
      entries: this.records.size,
      claims: this.claims,
      claimConflicts: this.claimConflicts,
      transitions: this.transitions
    };
  }
}
