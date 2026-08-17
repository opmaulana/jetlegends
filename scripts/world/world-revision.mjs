/**
 * World revision lifecycle.
 *
 * Compiled tiles and raw-source availability are independent facts, and Phase 4.5
 * learned this the hard way: Overture pruned release 2026-06-17.0 from the bucket
 * while tiles compiled from it remained perfectly valid.
 *
 *   Revision July
 *   |
 *   +-- READY London tile ....... usable indefinitely from our own object store
 *   |
 *   +-- MISSING Nairobi tile .... compilable only while July raw source exists
 *
 * So a revision has a lifecycle of its own:
 *
 *   ACTIVE_BUILDABLE  pinned raw source still available; READY serves, MISSING compiles
 *   CACHE_ONLY        raw source gone; READY still serves, MISSING must NOT compile
 *   RETIRED           no longer selected for new sessions
 *
 * The rule that matters most is the one in the middle: under CACHE_ONLY a missing
 * tile must fall back or force migration to the current buildable revision. It
 * must never be compiled from a newer Overture release while still claiming the
 * old revision, because that would silently mix two releases under one immutable
 * identity — exactly what the revision exists to prevent.
 */
export const REVISION_LIFECYCLE_STATES = ["ACTIVE_BUILDABLE", "CACHE_ONLY", "RETIRED"];

export class WorldRevisionError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "WorldRevisionError";
    this.detail = detail;
  }
}

export function isRevisionLifecycle(value) {
  return typeof value === "string" && REVISION_LIFECYCLE_STATES.includes(value);
}

/** Only a buildable revision may compile new tiles. */
export function mayCompile(lifecycle) {
  return lifecycle === "ACTIVE_BUILDABLE";
}

/** READY tiles serve from any non-retired revision; RETIRED serves existing sessions. */
export function mayServe(lifecycle) {
  return lifecycle === "ACTIVE_BUILDABLE" || lifecycle === "CACHE_ONLY";
}

/** Only a buildable revision should be handed to a new session. */
export function maySelectForNewSession(lifecycle) {
  return lifecycle === "ACTIVE_BUILDABLE";
}

export class WorldRevision {
  /**
   * @param {{
   *   worldRevision: string,
   *   overtureRelease: string,
   *   overtureSchemaVersion?: string,
   *   compilerVersion: string,
   *   lifecycle?: string,
   *   supportedLevels: readonly number[],
   *   stacCatalogUrl?: string,
   *   discoveredAt?: string
   * }} options
   */
  constructor({
    worldRevision,
    overtureRelease,
    overtureSchemaVersion,
    compilerVersion,
    lifecycle = "ACTIVE_BUILDABLE",
    supportedLevels,
    stacCatalogUrl,
    discoveredAt
  }) {
    if (!worldRevision || worldRevision === "latest") {
      throw new WorldRevisionError("A concrete immutable worldRevision is required.");
    }
    if (!overtureRelease || overtureRelease === "latest") {
      throw new WorldRevisionError("A concrete Overture release is required.");
    }
    if (!compilerVersion) throw new WorldRevisionError("A compilerVersion is required.");
    if (!isRevisionLifecycle(lifecycle)) {
      throw new WorldRevisionError(`Unknown revision lifecycle ${lifecycle}.`);
    }
    this.worldRevision = worldRevision;
    this.overtureRelease = overtureRelease;
    this.overtureSchemaVersion = overtureSchemaVersion ?? null;
    this.compilerVersion = compilerVersion;
    this.lifecycle = lifecycle;
    this.supportedLevels = [...(supportedLevels ?? [])];
    this.stacCatalogUrl = stacCatalogUrl ?? null;
    this.discoveredAt = discoveredAt ?? null;
  }

  get mayCompile() {
    return mayCompile(this.lifecycle);
  }

  get mayServe() {
    return mayServe(this.lifecycle);
  }

  /**
   * Refuse any compile request that does not match this revision's pinned release.
   *
   * This is the guard against the subtlest failure available here: compiling from
   * whatever Overture currently publishes and filing the result under an older
   * revision.
   */
  assertCompilable(release) {
    if (!this.mayCompile) {
      throw new WorldRevisionError(
        `World revision ${this.worldRevision} is ${this.lifecycle} and cannot compile new tiles. ` +
          `Existing READY tiles remain served; migrate to the current buildable revision to ` +
          `materialise new areas.`,
        { worldRevision: this.worldRevision, lifecycle: this.lifecycle }
      );
    }
    if (release && release !== this.overtureRelease) {
      throw new WorldRevisionError(
        `Refusing to compile revision ${this.worldRevision} (pinned to Overture ` +
          `${this.overtureRelease}) from release ${release}. A revision never mixes releases.`,
        { pinned: this.overtureRelease, attempted: release }
      );
    }
    return true;
  }

  /**
   * Recompute lifecycle from observed upstream availability.
   *
   * `availableReleases` is what discovery actually found upstream; a revision
   * whose pinned release has disappeared becomes CACHE_ONLY rather than failing,
   * because its compiled tiles are still perfectly good.
   */
  withObservedUpstream({ availableReleases, retired = false }) {
    const sourceAvailable = Array.isArray(availableReleases)
      ? availableReleases.includes(this.overtureRelease)
      : true;
    let lifecycle;
    if (retired) lifecycle = "RETIRED";
    else if (!sourceAvailable) lifecycle = "CACHE_ONLY";
    else if (this.lifecycle === "RETIRED") lifecycle = "RETIRED";
    else lifecycle = "ACTIVE_BUILDABLE";
    return new WorldRevision({ ...this.toJSON(), lifecycle });
  }

  toJSON() {
    return {
      worldRevision: this.worldRevision,
      overtureRelease: this.overtureRelease,
      overtureSchemaVersion: this.overtureSchemaVersion,
      compilerVersion: this.compilerVersion,
      lifecycle: this.lifecycle,
      supportedLevels: [...this.supportedLevels],
      stacCatalogUrl: this.stacCatalogUrl,
      discoveredAt: this.discoveredAt
    };
  }
}

/**
 * Compose the immutable revision identity.
 *
 * Everything that can change the bytes of a tile belongs in the name: the source
 * release and the compiler behaviour.
 */
export function composeWorldRevision({ overtureRelease, compilerVersion }) {
  if (!overtureRelease || overtureRelease === "latest") {
    throw new WorldRevisionError("A concrete Overture release is required.");
  }
  if (!compilerVersion) throw new WorldRevisionError("A compilerVersion is required.");
  return `jl-overture-${overtureRelease}-${compilerVersion}`;
}
