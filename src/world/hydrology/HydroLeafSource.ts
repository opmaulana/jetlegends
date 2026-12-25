/**
 * Worker-side hydrology leaves: fetch, decode, pack, cache.
 *
 * HydroRIVERS and HydroLAKES leaves are immutable for their release, so a
 * raster painted from them never goes stale and the hydro surface can be
 * ordinary cached imagery. Absent leaves (404, an SPA HTML fallback, or not
 * in an authoritative index) are remembered as absent.
 */
import { SemanticTileCodec } from "../semantic/SemanticTileCodec";
import {
  semanticTileKey,
  semanticTileUrl,
  type SemanticTileAddress,
  type SemanticTileEndpoint,
  type SemanticTileEnvelope
} from "../semantic/SemanticWorld";
import type { HydroGraphTile } from "./HydroGraph";
import type { HydroLakeTile } from "./HydroLakeField";
import { packLakes, packRivers, type PackedLakes, type PackedRivers } from "./HydroLeafPack";

export type HydroLeafKind = "hydroRivers" | "hydroLakes";

export interface HydroKindConfig {
  endpoint: SemanticTileEndpoint;
  /** When present, the complete list of leaves that exist. */
  indexedAddresses?: readonly SemanticTileAddress[];
}

export interface HydroLeafSourceConfig {
  overtureRelease: string;
  rivers?: HydroKindConfig;
  lakes?: HydroKindConfig;
}

export interface HydroLeafSourceTelemetry {
  resident: number;
  residentBytes: number;
  fetched: number;
  absent: number;
  failed: number;
  evicted: number;
}

type Packed = PackedRivers | PackedLakes;

interface Resident {
  packed: Packed;
  bytes: number;
}

export class HydroLeafSource {
  private readonly resident = new Map<string, Resident>();
  private readonly absent = new Set<string>();
  private readonly inFlight = new Map<string, Promise<Packed | undefined>>();
  private readonly indexed = new Map<HydroLeafKind, ReadonlySet<string>>();
  private residentBytes = 0;
  private fetched = 0;
  private failed = 0;
  private evicted = 0;

  constructor(
    readonly config: HydroLeafSourceConfig,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private readonly maximumBytes = 160 * 1024 * 1024,
    // A tile at the layer's coarsest level spans 16 leaves of each kind.
    private readonly maximumLeaves = 128
  ) {
    for (const [kind, kindConfig] of [
      ["hydroRivers", config.rivers],
      ["hydroLakes", config.lakes]
    ] as const) {
      if (kindConfig?.indexedAddresses) {
        this.indexed.set(
          kind,
          new Set(kindConfig.indexedAddresses.map((address) => semanticTileKey(address)))
        );
      }
    }
  }

  async rivers(addresses: readonly SemanticTileAddress[]): Promise<PackedRivers[]> {
    const loaded = await Promise.all(addresses.map((address) => this.load("hydroRivers", address)));
    return loaded.filter((leaf): leaf is PackedRivers => leaf !== undefined);
  }

  async lakes(addresses: readonly SemanticTileAddress[]): Promise<PackedLakes[]> {
    const loaded = await Promise.all(addresses.map((address) => this.load("hydroLakes", address)));
    return loaded.filter((leaf): leaf is PackedLakes => leaf !== undefined);
  }

  get telemetry(): HydroLeafSourceTelemetry {
    return {
      resident: this.resident.size,
      residentBytes: this.residentBytes,
      fetched: this.fetched,
      absent: this.absent.size,
      failed: this.failed,
      evicted: this.evicted
    };
  }

  private load(kind: HydroLeafKind, address: SemanticTileAddress): Promise<Packed | undefined> {
    const kindConfig = kind === "hydroRivers" ? this.config.rivers : this.config.lakes;
    if (!kindConfig) return Promise.resolve(undefined);
    const key = `${kind}:${semanticTileKey(address)}`;
    const cached = this.resident.get(key);
    if (cached) {
      // Refresh LRU order.
      this.resident.delete(key);
      this.resident.set(key, cached);
      return Promise.resolve(cached.packed);
    }
    const index = this.indexed.get(kind);
    if (this.absent.has(key) || (index && !index.has(semanticTileKey(address)))) {
      return Promise.resolve(undefined);
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const request = this.fetchLeaf(kind, kindConfig.endpoint, address, key).finally(() =>
      this.inFlight.delete(key)
    );
    this.inFlight.set(key, request);
    return request;
  }

  private async fetchLeaf(
    kind: HydroLeafKind,
    endpoint: SemanticTileEndpoint,
    address: SemanticTileAddress,
    key: string
  ): Promise<Packed | undefined> {
    let response: Response;
    try {
      response = await this.fetchImpl(semanticTileUrl(endpoint, address));
    } catch (error) {
      this.failed += 1;
      throw error;
    }
    if (response.status === 404) {
      this.absent.add(key);
      return undefined;
    }
    if (!response.ok) {
      this.failed += 1;
      throw new Error(`Hydrology leaf ${key} responded ${response.status}.`);
    }
    if ((response.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
      // Development servers answer unknown static paths with index.html.
      this.absent.add(key);
      return undefined;
    }
    const buffer = await response.arrayBuffer();
    this.fetched += 1;
    const envelope =
      endpoint.format === "json"
        ? (JSON.parse(new TextDecoder().decode(buffer)) as SemanticTileEnvelope<unknown>)
        : SemanticTileCodec.decode<unknown>(buffer, kind);
    if (envelope.overtureRelease !== this.config.overtureRelease) {
      throw new Error(
        `Hydrology leaf ${key} is release ${envelope.overtureRelease}; manifest is ${this.config.overtureRelease}.`
      );
    }
    const packed =
      kind === "hydroRivers"
        ? packRivers(
            (envelope.features as HydroGraphTile[]).filter(
              (feature) => Array.isArray(feature.nodes) && Array.isArray(feature.reaches)
            )
          )
        : packLakes(
            (envelope.features as HydroLakeTile[]).filter((feature) => Array.isArray(feature.lakes))
          );
    this.resident.set(key, { packed, bytes: packed.byteLength });
    this.residentBytes += packed.byteLength;
    this.evict();
    return packed;
  }

  private evict(): void {
    while (
      (this.resident.size > this.maximumLeaves || this.residentBytes > this.maximumBytes) &&
      this.resident.size > 1
    ) {
      const [oldestKey, oldest] = this.resident.entries().next().value as [string, Resident];
      this.resident.delete(oldestKey);
      this.residentBytes -= oldest.bytes;
      this.evicted += 1;
    }
  }
}
