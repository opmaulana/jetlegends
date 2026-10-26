/**
 * Worker-side road leaves: fetch, decode, adapt, validate, pack, cache.
 *
 * A semantic tile is immutable for its release, so a leaf decoded here is
 * valid for as long as the manifest is. Rasters painted from it can never go
 * stale, which is what lets the road surface be ordinary cached imagery that
 * is independent of where the aircraft is. Absent leaves (404, an SPA HTML
 * fallback, or not in an authoritative index) are remembered as absent.
 */
import { SemanticTileCodec } from "../semantic/SemanticTileCodec";
import {
  semanticTileKey,
  semanticTileUrl,
  type SemanticTileAddress,
  type SemanticTileEndpoint,
  type SemanticTileEnvelope
} from "../semantic/SemanticWorld";
import { adaptPlanetaryRoadTile } from "../semantic/PlanetaryTileAdapter";
import { isRoadSegment, type RoadGraphTile } from "./RoadGraph";
import { packRoadLeaf, type PackedRoadLeaf } from "./RoadLeafPack";

export interface RoadLeafSourceConfig {
  endpoint: SemanticTileEndpoint;
  overtureRelease: string;
  availableLevels: readonly number[];
  /** Planetary flat-feature tiles need adapting into RoadGraph tiles. */
  globalAddressable: boolean;
  /** When present, the complete list of leaves that exist. */
  indexedAddresses?: readonly SemanticTileAddress[];
}

export interface RoadLeaf {
  address: SemanticTileAddress;
  features: readonly RoadGraphTile[];
  packed: PackedRoadLeaf;
  /** Packed arrays plus the decoded feature objects light-field seeding still reads. */
  estimatedBytes: number;
}

/** Decoded segment objects weigh roughly this many times their packed arrays. */
const DECODED_OBJECT_FACTOR = 5;

export interface RoadLeafSourceTelemetry {
  resident: number;
  residentBytes: number;
  fetched: number;
  absent: number;
  failed: number;
  evicted: number;
}

export class RoadLeafSource {
  private readonly resident = new Map<string, RoadLeaf>();
  private readonly absent = new Set<string>();
  private readonly inFlight = new Map<string, Promise<RoadLeaf | undefined>>();
  private readonly indexed?: ReadonlySet<string>;
  private residentBytes = 0;
  private fetched = 0;
  private failed = 0;
  private evicted = 0;

  constructor(
    readonly config: RoadLeafSourceConfig,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private readonly maximumBytes = 192 * 1024 * 1024,
    private readonly maximumLeaves = 96
  ) {
    if (config.indexedAddresses) {
      this.indexed = new Set(config.indexedAddresses.map((address) => semanticTileKey(address)));
    }
  }

  /** The leaf if it exists (loading it if needed), else undefined. */
  load(address: SemanticTileAddress): Promise<RoadLeaf | undefined> {
    const key = semanticTileKey(address);
    const cached = this.resident.get(key);
    if (cached) {
      // Refresh LRU order.
      this.resident.delete(key);
      this.resident.set(key, cached);
      return Promise.resolve(cached);
    }
    if (this.absent.has(key) || (this.indexed && !this.indexed.has(key)))
      return Promise.resolve(undefined);
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const request = this.fetchLeaf(address, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  /** Every existing leaf among the candidates. */
  async loadAll(addresses: readonly SemanticTileAddress[]): Promise<RoadLeaf[]> {
    const leaves = await Promise.all(addresses.map((address) => this.load(address)));
    return leaves.filter((leaf): leaf is RoadLeaf => leaf !== undefined);
  }

  get telemetry(): RoadLeafSourceTelemetry {
    return {
      resident: this.resident.size,
      residentBytes: this.residentBytes,
      fetched: this.fetched,
      absent: this.absent.size,
      failed: this.failed,
      evicted: this.evicted
    };
  }

  clear(): void {
    this.resident.clear();
    this.absent.clear();
    this.residentBytes = 0;
  }

  private async fetchLeaf(
    address: SemanticTileAddress,
    key: string
  ): Promise<RoadLeaf | undefined> {
    let response: Response;
    try {
      response = await this.fetchImpl(semanticTileUrl(this.config.endpoint, address));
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
      throw new Error(`Road leaf ${key} responded ${response.status}.`);
    }
    if ((response.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
      // Development servers answer unknown static paths with index.html.
      this.absent.add(key);
      return undefined;
    }
    const buffer = await response.arrayBuffer();
    this.fetched += 1;
    const envelope =
      this.config.endpoint.format === "json"
        ? (JSON.parse(new TextDecoder().decode(buffer)) as SemanticTileEnvelope<unknown>)
        : SemanticTileCodec.decode<unknown>(buffer, "roads");
    if (envelope.overtureRelease !== this.config.overtureRelease) {
      throw new Error(
        `Road leaf ${key} is release ${envelope.overtureRelease}; manifest is ${this.config.overtureRelease}.`
      );
    }
    const adapted = this.config.globalAddressable
      ? adaptPlanetaryRoadTile(envelope as never)
      : (envelope.features as readonly RoadGraphTile[]);
    const features = adapted.filter(
      (tile) =>
        Array.isArray(tile.segments) &&
        tile.segments.every(isRoadSegment) &&
        Array.isArray(tile.connectors)
    );
    const packed = packRoadLeaf(features);
    const leaf: RoadLeaf = {
      address,
      features,
      packed,
      estimatedBytes: packed.byteLength * DECODED_OBJECT_FACTOR
    };
    this.resident.set(key, leaf);
    this.residentBytes += leaf.estimatedBytes;
    this.evict();
    return leaf;
  }

  private evict(): void {
    while (
      (this.resident.size > this.maximumLeaves || this.residentBytes > this.maximumBytes) &&
      this.resident.size > 1
    ) {
      const [oldestKey, oldest] = this.resident.entries().next().value as [string, RoadLeaf];
      this.resident.delete(oldestKey);
      this.residentBytes -= oldest.estimatedBytes;
      this.evicted += 1;
    }
  }
}
