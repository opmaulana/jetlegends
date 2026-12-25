/**
 * Terrain height under the aircraft, from the elevation service's grids.
 *
 * Physics, camera clearance and the ground shadow each ask for the ground
 * under the aircraft every frame. `globe.getHeight` answers by ray-testing
 * every triangle of the deepest resident terrain tile: about 0.3 ms a call
 * (up to 1 ms on dense tiles), so two or three calls took a large bite of a
 * 120 Hz frame. The service's grids answer in O(1). The probe keeps the
 * tiles around the aircraft requested and resident at a level that follows
 * its clearance: fine near the ground, coarse at cruise, where a few metres
 * of error do not matter and fine tiles would only churn.
 *
 * Runways never reach this: the game uses surveyed runway heights there.
 */
import { Math as CesiumMath, type Cartographic } from "cesium";
import {
  elevationTileKey,
  geographicTileFor,
  geographicTilesCovering,
  type TileAddress
} from "../../world/elevation/ElevationGrid";

export interface AircraftGroundSource {
  sample(longitude: number, latitude: number): number | undefined;
  prefetch(tiles: readonly TileAddress[]): void;
}

/** Terrain level for a clearance above the ground: tiles of ~300 m near it, ~10 km at cruise. */
export function aircraftGroundLevel(clearanceMeters: number): number {
  if (clearanceMeters < 2_000) return 16;
  if (clearanceMeters < 8_000) return 14;
  return 12;
}

/** Re-request the current tiles this often (calls), so they stay resident while parked. */
const RETOUCH_INTERVAL = 120;

export class AircraftGroundProbe {
  private lastKey = -1;
  private calls = 0;
  private lastGround = 0;

  constructor(
    private readonly ground: AircraftGroundSource,
    /** Used only until the first grid under the aircraft is resident. */
    private readonly fallback: (position: Cartographic) => number | undefined,
    /** Height of the viewpoint above the ellipsoid, to pick the grid level. */
    private readonly viewpointHeight: () => number
  ) {}

  getHeight(position: Cartographic): number | undefined {
    const longitude = CesiumMath.toDegrees(position.longitude);
    const latitude = CesiumMath.toDegrees(position.latitude);
    const level = aircraftGroundLevel(this.viewpointHeight() - this.lastGround);
    const key = elevationTileKey(geographicTileFor(longitude, latitude, level));
    this.calls += 1;
    if (key !== this.lastKey || this.calls % RETOUCH_INTERVAL === 0) {
      this.lastKey = key;
      // The tile under the aircraft and the neighbours it is nearest to.
      const half = 90 / 2 ** level;
      this.ground.prefetch(
        geographicTilesCovering(
          {
            west: longitude - half,
            south: latitude - half,
            east: longitude + half,
            north: latitude + half
          },
          level
        )
      );
    }
    const height = this.ground.sample(longitude, latitude) ?? this.fallback(position);
    if (height !== undefined && Number.isFinite(height)) this.lastGround = height;
    return height;
  }
}
