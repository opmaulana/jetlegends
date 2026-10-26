/**
 * What feature placement needs from the ground: O(1) heights, and a way to
 * wait until the heights for an area exist. Implemented by
 * TerrainElevationService; tests use `flatGround`.
 */
import { geographicTileFor, elevationTileKey, type TileAddress } from "./ElevationGrid";

export interface GroundSource {
  /** Metres above the ellipsoid, or undefined where no grid is resident. */
  sample(longitude: number, latitude: number): number | undefined;
  areTilesReady(tiles: readonly TileAddress[]): boolean;
  ensureTiles(tiles: readonly TileAddress[]): Promise<void>;
}

/**
 * Terrain level features are grounded at. Level 15 tiles are ~0.6 km with a
 * geometric error of a couple of metres, fine enough that a building viewed
 * from the runway does not float, coarse enough that a city is a few hundred
 * tile requests.
 */
export const FEATURE_GROUND_LEVEL = 15;

/** The distinct terrain tiles under a set of points. */
export function groundTilesForPoints(
  points: Iterable<{ longitude: number; latitude: number }>,
  level = FEATURE_GROUND_LEVEL
): TileAddress[] {
  const tiles = new Map<number, TileAddress>();
  for (const point of points) {
    const tile = geographicTileFor(point.longitude, point.latitude, level);
    tiles.set(elevationTileKey(tile), tile);
  }
  return [...tiles.values()];
}

/**
 * Ground under a footprint: the lowest of its vertices (at most `maximumSamples`
 * of them), so a building on a slope is buried on the uphill side rather than
 * floating on the downhill one.
 */
export function footprintGround(
  ground: GroundSource,
  ring: readonly { longitude: number; latitude: number }[],
  fallback: number,
  maximumSamples = 8
): number {
  if (ring.length === 0) return fallback;
  const step = Math.max(1, Math.floor(ring.length / maximumSamples));
  let lowest = Number.POSITIVE_INFINITY;
  for (let index = 0; index < ring.length; index += step) {
    const height = ground.sample(ring[index].longitude, ring[index].latitude);
    if (height !== undefined && height < lowest) lowest = height;
  }
  return Number.isFinite(lowest) ? lowest : fallback;
}

/** Constant ground, for tests and terrain-less worlds. */
export function flatGround(height = 0): GroundSource {
  return {
    sample: () => height,
    areTilesReady: () => true,
    ensureTiles: () => Promise.resolve()
  };
}
