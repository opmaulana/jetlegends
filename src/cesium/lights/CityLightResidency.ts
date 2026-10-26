/**
 * Which night-city cells exist, around the aircraft, and keeping them built.
 *
 * Cells are Web Mercator z13 tiles. Each is built once in a world worker from
 * the immutable road leaves under it and resident ground heights, then handed
 * to the CityLightField for a budgeted upload. A cell is rebuilt only when
 * what it was built for changes: traffic entering or leaving the near ring,
 * or the regional emission band.
 */
import {
  leafAffinityKey,
  leafCandidates,
  mercatorTileBounds
} from "../../world/roads/RoadLeafAddressing";
import { latitudeFromMercatorY, MERCATOR_EXTENT } from "../../world/roads/RoadLeafPack";
import type { SemanticTileAddress } from "../../world/semantic/SemanticWorld";
import type { WorldWorkerTransport } from "../../world/worker/WorldWorkerPool";
import type { DegreesRectangle } from "../../world/elevation/ElevationGrid";
import type { RoadLeafAvailability } from "../roads/RoadSurfaceImageryProvider";
import type { CityLightField } from "./CityLightField";

export const LIGHT_CELL_LEVEL = 13;

export interface LightResidencyElevation {
  ensure(rectangle: DegreesRectangle, level: number): Promise<void>;
}

export interface LightResidencyFrame {
  latitude: number;
  longitude: number;
  altitudeMeters: number;
  /** Whether new cells should be built at all (night, layer on). */
  building: boolean;
  regionalEmission: number;
  settlementIntensity: number;
  nowMs: number;
}

export interface CityLightResidencyOptions {
  workers: WorldWorkerTransport;
  elevation: LightResidencyElevation;
  availability: RoadLeafAvailability;
  availableLevels: readonly number[];
  field: CityLightField;
  /** Cells in each direction around the aircraft's cell. */
  radius?: number;
  maximumConcurrentBuilds?: number;
}

interface CellRecord {
  address: SemanticTileAddress;
  state: "building" | "built";
  traffic: boolean;
  emissionBand: number;
  generation: number;
}

export interface CityLightResidencyStats {
  wanted: number;
  built: number;
  building: number;
  rebuilds: number;
  failures: number;
}

const UPDATE_INTERVAL_MS = 250;
const TRAFFIC_RADIUS_METERS = 7_500;
const TRAFFIC_MAXIMUM_ALTITUDE_METERS = 4_000;

export function mercatorTileFor(
  latitude: number,
  longitude: number,
  level: number
): SemanticTileAddress {
  const count = 2 ** level;
  const x = Math.floor(((longitude + 180) / 360) * count);
  const sin = Math.sin((Math.max(-85.0511, Math.min(85.0511, latitude)) * Math.PI) / 180);
  const y = Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * count);
  return {
    z: level,
    x: Math.min(count - 1, Math.max(0, x)),
    y: Math.min(count - 1, Math.max(0, y))
  };
}

export function mercatorTileRectangle(tile: SemanticTileAddress): DegreesRectangle {
  const bounds = mercatorTileBounds(tile);
  return {
    west: (bounds.minX / MERCATOR_EXTENT) * 180,
    east: (bounds.maxX / MERCATOR_EXTENT) * 180,
    south: latitudeFromMercatorY(bounds.minY),
    north: latitudeFromMercatorY(bounds.maxY)
  };
}

function cellKey(address: SemanticTileAddress): string {
  return `${address.z}/${address.x}/${address.y}`;
}

function distanceToRectangleMeters(
  latitude: number,
  longitude: number,
  rectangle: DegreesRectangle
): number {
  const clampedLongitude = Math.max(rectangle.west, Math.min(rectangle.east, longitude));
  const clampedLatitude = Math.max(rectangle.south, Math.min(rectangle.north, latitude));
  const cosLatitude = Math.cos((latitude * Math.PI) / 180);
  return Math.hypot(
    (clampedLongitude - longitude) * 111_320 * cosLatitude,
    (clampedLatitude - latitude) * 110_540
  );
}

export class CityLightResidency {
  private readonly cells = new Map<string, CellRecord>();
  /** Cells whose last build failed are not retried before this time. */
  private readonly retryAfter = new Map<string, number>();
  private readonly radius: number;
  private readonly maximumConcurrentBuilds: number;
  private lastUpdateMs = Number.NEGATIVE_INFINITY;
  private inFlight = 0;
  private rebuilds = 0;
  private failures = 0;
  private wanted = 0;
  private destroyed = false;

  constructor(private readonly options: CityLightResidencyOptions) {
    this.radius = options.radius ?? 2;
    this.maximumConcurrentBuilds = options.maximumConcurrentBuilds ?? 2;
  }

  update(frame: LightResidencyFrame): void {
    if (this.destroyed || frame.nowMs - this.lastUpdateMs < UPDATE_INTERVAL_MS) return;
    this.lastUpdateMs = frame.nowMs;
    const center = mercatorTileFor(frame.latitude, frame.longitude, LIGHT_CELL_LEVEL);
    const wanted = new Map<string, SemanticTileAddress>();
    const span = 2 ** LIGHT_CELL_LEVEL;
    for (let dy = -this.radius; dy <= this.radius; dy += 1) {
      for (let dx = -this.radius; dx <= this.radius; dx += 1) {
        const y = center.y + dy;
        if (y < 0 || y >= span) continue;
        const address = { z: LIGHT_CELL_LEVEL, x: (((center.x + dx) % span) + span) % span, y };
        wanted.set(cellKey(address), address);
      }
    }
    this.wanted = wanted.size;
    // Release beyond the ring plus one cell of hysteresis.
    for (const [key, record] of this.cells) {
      const ring = Math.max(
        Math.abs(record.address.x - center.x),
        Math.abs(record.address.y - center.y)
      );
      if (ring <= this.radius + 1) continue;
      this.cells.delete(key);
      this.retryAfter.delete(key);
      this.options.field.removeCell(key);
    }
    if (!frame.building) return;
    const emissionBand = Math.round(
      Math.max(frame.regionalEmission, frame.settlementIntensity) * 4
    );
    // Nearest first, so a newly entered ring lights from the aircraft outward.
    const ordered = [...wanted.values()].sort(
      (a, b) =>
        Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y)
    );
    for (const address of ordered) {
      if (this.inFlight >= this.maximumConcurrentBuilds) break;
      const key = cellKey(address);
      if ((this.retryAfter.get(key) ?? 0) > frame.nowMs) continue;
      const rectangle = mercatorTileRectangle(address);
      const distance = distanceToRectangleMeters(frame.latitude, frame.longitude, rectangle);
      const traffic =
        distance <= TRAFFIC_RADIUS_METERS &&
        frame.altitudeMeters <= TRAFFIC_MAXIMUM_ALTITUDE_METERS;
      const record = this.cells.get(key);
      if (record) {
        if (record.state === "building") continue;
        if (record.traffic === traffic && record.emissionBand === emissionBand) continue;
        this.rebuilds += 1;
      }
      const leaves: SemanticTileAddress[] = [];
      let pending = false;
      for (const candidate of leafCandidates(address, this.options.availableLevels)) {
        const state = this.options.availability.state(candidate);
        if (state === "pending") pending = true;
        else if (state === "ready") leaves.push(candidate);
      }
      if (pending) continue;
      this.build(key, address, rectangle, leaves, traffic, emissionBand, distance, frame);
    }
  }

  get stats(): CityLightResidencyStats {
    let built = 0;
    let building = 0;
    for (const record of this.cells.values()) {
      if (record.state === "built") built += 1;
      else building += 1;
    }
    return {
      wanted: this.wanted,
      built,
      building,
      rebuilds: this.rebuilds,
      failures: this.failures
    };
  }

  /** Release every cell (layer switched off); they rebuild when it returns. */
  clear(): void {
    for (const key of this.cells.keys()) this.options.field.removeCell(key);
    this.cells.clear();
    this.retryAfter.clear();
  }

  destroy(): void {
    this.destroyed = true;
    for (const key of this.cells.keys()) this.options.field.removeCell(key);
    this.cells.clear();
  }

  private build(
    key: string,
    address: SemanticTileAddress,
    rectangle: DegreesRectangle,
    leaves: readonly SemanticTileAddress[],
    traffic: boolean,
    emissionBand: number,
    distance: number,
    frame: LightResidencyFrame
  ): void {
    const previous = this.cells.get(key);
    const generation = (previous?.generation ?? 0) + 1;
    const record: CellRecord = { address, state: "building", traffic, emissionBand, generation };
    this.cells.set(key, record);
    this.inFlight += 1;
    // Near cells ground at building precision; the outer ring at half of it.
    const level = distance <= 4_000 ? 15 : 14;
    const finish = () => {
      this.inFlight -= 1;
    };
    void this.options.elevation
      .ensure(rectangle, level)
      .then(() => {
        if (this.destroyed || this.cells.get(key) !== record) return undefined;
        return this.options.workers.request(
          {
            type: "lights:build",
            cell: address,
            leaves,
            settlementIntensity: frame.settlementIntensity,
            regionalEmission: frame.regionalEmission,
            traffic
          },
          { affinity: leafAffinityKey(address, this.options.availableLevels) }
        );
      })
      .then(
        (payload) => {
          finish();
          if (!payload || this.destroyed || this.cells.get(key) !== record) return;
          record.state = "built";
          if (payload.lampCount > 0 || payload.vehicleLightCount > 0)
            this.options.field.setCell(payload);
          else this.options.field.removeCell(key);
        },
        (error: unknown) => {
          finish();
          this.failures += 1;
          if (this.cells.get(key) !== record) return;
          // Never leave a drawn cell the residency no longer tracks.
          this.cells.delete(key);
          this.options.field.removeCell(key);
          this.retryAfter.set(key, frame.nowMs + 10_000);
          console.warn(`Night light cell ${key} failed to build.`, error);
        }
      );
  }
}
