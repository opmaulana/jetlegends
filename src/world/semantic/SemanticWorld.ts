export const JET_LEGENDS_SEMANTIC_SCHEMA_VERSION = 1;
export const SEMANTIC_TILE_FORMAT_VERSION = 1;

export type SemanticTheme =
  | "transportation"
  | "buildings"
  | "water"
  | "bathymetry"
  | "infrastructure"
  | "landUse"
  | "landCover"
  | "places";
export type SemanticTileKind =
  | "roads"
  | "buildings"
  | "water"
  | "bathymetry"
  | "infrastructure"
  | "landUse"
  | "landCover"
  | "places"
  | "hydroRivers"
  | "hydroLakes"
  | "surfaceWater";

export interface SourceIdentity {
  dataset: string;
  recordId?: string;
  license?: string;
  confidence?: number;
  updateTime?: string;
  property?: string;
}

export interface SemanticTileAddress {
  z: number;
  x: number;
  y: number;
}

export interface SemanticTileEndpoint {
  template: string;
  format: "jlst" | "json";
}

/**
 * How to interpret the absence of a tile.
 *
 * `indexed-static` — the finite regional packs (NYC, Rotterdam). `tileIndex` is
 * authoritative and a 404 means the tile genuinely holds nothing, so it can be
 * negative-cached forever.
 *
 * `global-addressable` — any valid Earth tile may be compiled on demand. A 404
 * means "not compiled yet" and must be retried with bounded backoff. There is
 * deliberately no global tile index: listing every tile on Earth is exactly the
 * artefact this phase exists to avoid.
 */
export type SemanticCoverageMode = "indexed-static" | "global-addressable";

export const SEMANTIC_COVERAGE_MODES = [
  "indexed-static",
  "global-addressable"
] as const satisfies readonly SemanticCoverageMode[];

/** Batch tile-state lookup for lazily compiled coverage. */
export interface SemanticAvailabilityEndpoint {
  /** Absolute or manifest-relative URL accepting a batch of addresses. */
  url: string;
  /** Hard cap on addresses per request, so one call cannot ask about a continent. */
  maximumBatch: number;
  /** Optional warm-request URL; absent means this deployment is read-only. */
  warmUrl?: string;
}

export interface SemanticWorldManifest {
  schemaVersion: number;
  tileFormatVersion: number;
  overtureRelease: string;
  overtureSchemaVersion: string;
  generatedAt: string;
  tileAddressing: "web-mercator-zxy";
  availableLevels: readonly number[];
  themes: readonly SemanticTheme[];
  roads: SemanticTileEndpoint;
  buildings: SemanticTileEndpoint;
  /** Optional Phase-4 products. Older regional manifests remain valid. */
  water?: SemanticTileEndpoint;
  bathymetry?: SemanticTileEndpoint;
  infrastructure?: SemanticTileEndpoint;
  landUse?: SemanticTileEndpoint;
  landCover?: SemanticTileEndpoint;
  places?: SemanticTileEndpoint;
  hydroRivers?: SemanticTileEndpoint;
  hydroLakes?: SemanticTileEndpoint;
  surfaceWater?: SemanticTileEndpoint;
  attribution: readonly string[];
  sourceAttribution?: Readonly<Record<string, readonly string[]>>;
  featureFlags?: Readonly<Record<string, boolean>>;
  /** Exact adaptive leaf addresses emitted for each theme. */
  tileIndex?: Partial<Record<SemanticTileKind, readonly SemanticTileAddress[]>>;
  /**
   * Absent means `indexed-static`, so every manifest published before Phase 4.5
   * keeps its exact previous meaning without being rewritten.
   */
  coverageMode?: SemanticCoverageMode;
  /** Required for `global-addressable`; meaningless for indexed packs. */
  availability?: SemanticAvailabilityEndpoint;
  /**
   * Immutable world identity, e.g. `jl-overture-2026-07-15.0-c3`. Pins the
   * Overture release, semantic schema, tile format and compiler behaviour
   * together so tiles from two releases can never be mixed under one revision.
   */
  worldRevision?: string;
  compilerVersion?: string;
  /** Compiler-produced building semantics carried by this immutable revision. */
  urbanCompilerVersion?: string;
  /** Zoom levels the compiler will accept work for under global coverage. */
  supportedLevels?: readonly number[];
}

/** Backward-compatible default: a manifest without the field is a finite pack. */
export function resolveCoverageMode(manifest: SemanticWorldManifest): SemanticCoverageMode {
  return manifest.coverageMode ?? "indexed-static";
}

export function isGlobalAddressable(manifest: SemanticWorldManifest): boolean {
  return resolveCoverageMode(manifest) === "global-addressable";
}

/** Fail-closed capability check: runtime flags cannot reinterpret a c1/regional pack as c2. */
export function supportsCompiledUrbanTiles(
  manifest: Pick<
    SemanticWorldManifest,
    "compilerVersion" | "urbanCompilerVersion" | "worldRevision" | "coverageMode"
  >
): boolean {
  const compiler = /^c(\d+)$/.exec(manifest.compilerVersion ?? "");
  return Boolean(
    compiler &&
    manifest.coverageMode === "global-addressable" &&
    Number(compiler[1]) >= 2 &&
    manifest.urbanCompilerVersion === "u1" &&
    manifest.worldRevision?.endsWith(`-${manifest.compilerVersion}`)
  );
}

export const OPTIONAL_SEMANTIC_TILE_KINDS = [
  "water",
  "bathymetry",
  "infrastructure",
  "landUse",
  "landCover",
  "places",
  "hydroRivers",
  "hydroLakes",
  "surfaceWater"
] as const satisfies readonly SemanticTileKind[];

export interface SemanticTileBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface SemanticTileEnvelope<T> {
  schemaVersion: number;
  tileFormatVersion: number;
  kind: SemanticTileKind;
  address: SemanticTileAddress;
  overtureRelease: string;
  generatedAt: string;
  /** Present only on compiler-canonical c2 building tiles. */
  urbanCompilerVersion?: string;
  urbanMode?: "compiled-basic";
  features: readonly T[];
}

export function semanticTileKey(address: SemanticTileAddress): string {
  return `${address.z}/${address.x}/${address.y}`;
}

export function semanticTileUrl(
  endpoint: SemanticTileEndpoint,
  address: SemanticTileAddress
): string {
  return (
    endpoint.template
      // URL() correctly escapes braces in a relative manifest template. Accept
      // both forms so resolving a manifest against its source URL cannot disable
      // all tile requests by turning `{z}` into the literal `%7Bz%7D`.
      .replace(/\{z\}|%7Bz%7D/gi, String(address.z))
      .replace(/\{x\}|%7Bx%7D/gi, String(address.x))
      .replace(/\{y\}|%7By%7D/gi, String(address.y))
  );
}

export function assertCompatibleManifest(value: unknown): asserts value is SemanticWorldManifest {
  if (!value || typeof value !== "object") {
    throw new Error("Semantic world manifest is not an object.");
  }
  const manifest = value as Partial<SemanticWorldManifest>;
  if (manifest.schemaVersion !== JET_LEGENDS_SEMANTIC_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported semantic schema ${String(manifest.schemaVersion)}; ` +
        `runtime requires ${JET_LEGENDS_SEMANTIC_SCHEMA_VERSION}.`
    );
  }
  if (manifest.tileFormatVersion !== SEMANTIC_TILE_FORMAT_VERSION) {
    throw new Error(
      `Unsupported semantic tile format ${String(manifest.tileFormatVersion)}; ` +
        `runtime requires ${SEMANTIC_TILE_FORMAT_VERSION}.`
    );
  }
  if (manifest.tileAddressing !== "web-mercator-zxy") {
    throw new Error(`Unsupported semantic tile addressing ${String(manifest.tileAddressing)}.`);
  }
  if (!manifest.overtureRelease || manifest.overtureRelease === "latest") {
    throw new Error("Semantic manifest must name a concrete Overture release.");
  }
  if (!Array.isArray(manifest.availableLevels) || manifest.availableLevels.length === 0) {
    throw new Error("Semantic manifest has no available levels.");
  }
  for (const kind of ["roads", "buildings", ...OPTIONAL_SEMANTIC_TILE_KINDS] as const) {
    const endpoint = manifest[kind];
    if (!endpoint) continue;
    if (!endpoint.template || (endpoint.format !== "jlst" && endpoint.format !== "json")) {
      throw new Error(`Semantic manifest has an invalid ${kind} endpoint.`);
    }
  }
  const coverageMode = manifest.coverageMode ?? "indexed-static";
  if (!(SEMANTIC_COVERAGE_MODES as readonly string[]).includes(coverageMode)) {
    throw new Error(`Unsupported semantic coverage mode ${String(manifest.coverageMode)}.`);
  }
  if (coverageMode === "global-addressable") {
    // Without a batch availability endpoint the client would have to probe every
    // wanted address individually and could never distinguish "not compiled yet"
    // from "empty", which is the whole point of the mode. Fail closed.
    const availability = manifest.availability;
    if (!availability || typeof availability.url !== "string" || !availability.url) {
      throw new Error("A global-addressable semantic manifest requires an availability endpoint.");
    }
    if (
      typeof availability.maximumBatch !== "number" ||
      !Number.isFinite(availability.maximumBatch) ||
      availability.maximumBatch < 1
    ) {
      throw new Error("Semantic availability endpoint needs a positive maximumBatch.");
    }
    if (!manifest.worldRevision) {
      throw new Error(
        "A global-addressable semantic manifest requires an immutable worldRevision."
      );
    }
    if (!Array.isArray(manifest.supportedLevels) || manifest.supportedLevels.length === 0) {
      throw new Error("A global-addressable semantic manifest requires supportedLevels.");
    }
  }
  const compilerRevision = /^c(\d+)$/.exec(manifest.compilerVersion ?? "");
  const requiresUrbanMarker = Boolean(compilerRevision && Number(compilerRevision[1]) >= 2);
  if (
    (requiresUrbanMarker || manifest.urbanCompilerVersion !== undefined) &&
    !supportsCompiledUrbanTiles(manifest)
  ) {
    throw new Error(
      "Compiled urban semantics require global-addressable coverage, urbanCompilerVersion u1, " +
        "and a matching c2+ world revision."
    );
  }
}

export function webMercatorTileFor(
  latitudeDegrees: number,
  longitudeDegrees: number,
  zoom: number
): SemanticTileAddress {
  const z = Math.max(0, Math.floor(zoom));
  const scale = 2 ** z;
  const longitude = ((((longitudeDegrees + 180) % 360) + 360) % 360) - 180;
  const latitude = Math.max(-85.05112878, Math.min(85.05112878, latitudeDegrees));
  const latRadians = (latitude * Math.PI) / 180;
  return {
    z,
    x: Math.max(0, Math.min(scale - 1, Math.floor(((longitude + 180) / 360) * scale))),
    y: Math.max(
      0,
      Math.min(
        scale - 1,
        Math.floor((1 - Math.asinh(Math.tan(latRadians)) / Math.PI) * 0.5 * scale)
      )
    )
  };
}

export function semanticTileBounds(address: SemanticTileAddress): SemanticTileBounds {
  const scale = 2 ** address.z;
  const longitude = (x: number) => (x / scale) * 360 - 180;
  const latitude = (y: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / scale))) * 180) / Math.PI;
  return {
    west: longitude(address.x),
    east: longitude(address.x + 1),
    north: latitude(address.y),
    south: latitude(address.y + 1)
  };
}

export function geodesicDistanceMeters(
  latitudeA: number,
  longitudeA: number,
  latitudeB: number,
  longitudeB: number
): number {
  const radians = Math.PI / 180;
  const aLatitude = latitudeA * radians;
  const bLatitude = latitudeB * radians;
  const deltaLatitude = (latitudeB - latitudeA) * radians;
  const deltaLongitude = ((((longitudeB - longitudeA + 540) % 360) - 180) * Math.PI) / 180;
  const chord =
    Math.sin(deltaLatitude * 0.5) ** 2 +
    Math.cos(aLatitude) * Math.cos(bLatitude) * Math.sin(deltaLongitude * 0.5) ** 2;
  return 6_371_008.8 * 2 * Math.atan2(Math.sqrt(chord), Math.sqrt(Math.max(0, 1 - chord)));
}

/** Conservative circle/mercator-cell intersection for indexed adaptive leaves. */
export function semanticTileIntersectsRadius(
  address: SemanticTileAddress,
  latitude: number,
  longitude: number,
  radiusMeters: number
): boolean {
  const bounds = semanticTileBounds(address);
  const nearestLatitude = Math.max(bounds.south, Math.min(bounds.north, latitude));
  const nearestLongitude = Math.max(bounds.west, Math.min(bounds.east, longitude));
  return (
    geodesicDistanceMeters(latitude, longitude, nearestLatitude, nearestLongitude) <=
    Math.max(0, radiusMeters)
  );
}

export function semanticTileCenterDistanceMeters(
  address: SemanticTileAddress,
  latitude: number,
  longitude: number
): number {
  const bounds = semanticTileBounds(address);
  return geodesicDistanceMeters(
    latitude,
    longitude,
    (bounds.south + bounds.north) * 0.5,
    (bounds.west + bounds.east) * 0.5
  );
}

export function neighboringTiles(
  center: SemanticTileAddress,
  radius: number
): SemanticTileAddress[] {
  const scale = 2 ** center.z;
  const addresses: SemanticTileAddress[] = [];
  for (let dy = -radius; dy <= radius; dy += 1) {
    const y = center.y + dy;
    if (y < 0 || y >= scale) continue;
    for (let dx = -radius; dx <= radius; dx += 1) {
      addresses.push({
        z: center.z,
        x: (center.x + dx + scale) % scale,
        y
      });
    }
  }
  return addresses;
}

/** Runtime credit registry. Providers retain their own Cesium/Google credits. */
export class WorldDataAttributionRegistry {
  private readonly credits = new Set<string>();

  add(credit: string): void {
    const normalized = credit.trim();
    if (normalized) this.credits.add(normalized);
  }

  addManifest(manifest: SemanticWorldManifest): void {
    manifest.attribution.forEach((credit) => this.add(credit));
    Object.values(manifest.sourceAttribution ?? {})
      .flat()
      .forEach((credit) => this.add(credit));
  }

  list(): readonly string[] {
    return [...this.credits].sort();
  }
}
