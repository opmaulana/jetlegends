/**
 * Explicit lifecycle for a compiled world tile.
 *
 * The distinction that matters throughout Phase 4.5 is that `MISSING` means
 * "no compiled object exists at this key yet", NOT "no real-world data exists
 * here". A globally addressable world has no finite tile index, so absence from
 * the compiled cache is a statement about our cache, never about the planet.
 * `UNSUPPORTED` is the only state that means "never ask again".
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
] as const;

export type WorldTileState = (typeof WORLD_TILE_STATES)[number];

export function isWorldTileState(value: unknown): value is WorldTileState {
  return typeof value === "string" && (WORLD_TILE_STATES as readonly string[]).includes(value);
}

/** A tile whose bytes can be fetched right now. */
export function isServable(state: WorldTileState): boolean {
  return state === "READY";
}

/**
 * A tile worth asking about again later. `MISSING` counts: under
 * `global-addressable` coverage it is the normal precursor to a build, not a
 * dead end.
 */
export function isRetryable(state: WorldTileState): boolean {
  return (
    state === "UNKNOWN" ||
    state === "MISSING" ||
    state === "QUEUED" ||
    state === "BUILDING" ||
    state === "FAILED_RETRYABLE"
  );
}

/** A tile that must never be requested or enqueued again. */
export function isTerminalFailure(state: WorldTileState): boolean {
  return state === "FAILED_PERMANENT" || state === "UNSUPPORTED";
}

/** A tile a warm coordinator may legitimately claim and compile. */
export function isCompilable(state: WorldTileState): boolean {
  return state === "UNKNOWN" || state === "MISSING" || state === "FAILED_RETRYABLE";
}

/** True while a build is already in flight, so a second claim must not compile. */
export function isClaimed(state: WorldTileState): boolean {
  return state === "QUEUED" || state === "BUILDING";
}

export interface WorldTileStateRecord {
  state: WorldTileState;
  /** Identifies the build attempt that owns a QUEUED/BUILDING claim. */
  buildId?: string;
  claimedAt?: number;
  /**
   * Wall-clock expiry of a BUILDING claim. A worker that dies must not leave a
   * permanent zombie, so an expired lease makes the tile compilable again.
   */
  leaseUntil?: number;
  attempts?: number;
  /** SHA-256 of the published object. Immutable per revision + key. */
  digest?: string;
  bytes?: number;
  publishedAt?: number;
  error?: string;
}

export interface WorldTileStateTransition {
  from: WorldTileState;
  to: WorldTileState;
}

/**
 * Legal transitions. Publication is the only path to READY, so a tile can never
 * be advertised before its bytes are durably stored and verified.
 */
const ALLOWED: Readonly<Record<WorldTileState, readonly WorldTileState[]>> = {
  UNKNOWN: ["MISSING", "READY", "QUEUED", "UNSUPPORTED"],
  MISSING: ["QUEUED", "UNSUPPORTED", "READY"],
  QUEUED: ["BUILDING", "FAILED_RETRYABLE", "FAILED_PERMANENT", "MISSING"],
  BUILDING: ["READY", "FAILED_RETRYABLE", "FAILED_PERMANENT", "MISSING"],
  READY: ["MISSING"],
  FAILED_RETRYABLE: ["QUEUED", "FAILED_PERMANENT", "MISSING"],
  FAILED_PERMANENT: [],
  UNSUPPORTED: []
};

export function canTransition(from: WorldTileState, to: WorldTileState): boolean {
  if (from === to) return true;
  return (ALLOWED[from] ?? []).includes(to);
}

export function assertTransition(from: WorldTileState, to: WorldTileState): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal world tile transition ${from} -> ${to}.`);
  }
}

/**
 * A BUILDING claim whose lease has expired is treated as retryable so the tile
 * can be rebuilt, rather than blocking on a worker that is never coming back.
 */
export function effectiveState(
  record: WorldTileStateRecord,
  nowMs: number
): WorldTileState {
  if (record.state === "BUILDING" || record.state === "QUEUED") {
    if (record.leaseUntil !== undefined && record.leaseUntil <= nowMs) {
      return "FAILED_RETRYABLE";
    }
  }
  return record.state;
}
