export const JET_LEGENDS_SEMANTIC_SCHEMA_VERSION = 1;
export const SEMANTIC_TILE_FORMAT_VERSION = 1;

export type SemanticTheme = "transportation" | "buildings";
export type SemanticTileKind = "roads" | "buildings";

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
  attribution: readonly string[];
  sourceAttribution?: Readonly<Record<string, readonly string[]>>;
  featureFlags?: Readonly<Record<string, boolean>>;
}

export interface SemanticTileEnvelope<T> {
  schemaVersion: number;
  tileFormatVersion: number;
  kind: SemanticTileKind;
  address: SemanticTileAddress;
  overtureRelease: string;
  generatedAt: string;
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
