/**
 * Which semantic leaves can hold data for a Web Mercator raster tile.
 *
 * Semantic tiles are adaptive: a dense region is emitted at deeper levels, a
 * sparse one at shallower levels, never both for the same area. A raster
 * tile at zoom z is therefore covered by its ancestor at every advertised
 * level <= z plus its descendants at every advertised level > z; whichever of
 * those exist are exactly its leaves. Pure and worker-safe.
 */
import type { SemanticTileAddress } from "../semantic/SemanticWorld";
import { MERCATOR_EXTENT } from "./RoadLeafPack";

export interface MercatorBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function mercatorTileBounds(tile: SemanticTileAddress): MercatorBounds {
  const span = (2 * MERCATOR_EXTENT) / 2 ** tile.z;
  const minX = -MERCATOR_EXTENT + tile.x * span;
  const maxY = MERCATOR_EXTENT - tile.y * span;
  return { minX, minY: maxY - span, maxX: minX + span, maxY };
}

/** Descendants deeper than this many levels are not enumerated (raster too coarse to matter). */
export const MAXIMUM_DESCENT_LEVELS = 3;

export function leafCandidates(
  tile: SemanticTileAddress,
  availableLevels: readonly number[]
): SemanticTileAddress[] {
  const candidates: SemanticTileAddress[] = [];
  for (const level of [...availableLevels].sort((a, b) => a - b)) {
    if (level <= tile.z) {
      const shift = tile.z - level;
      candidates.push({ z: level, x: tile.x >> shift, y: tile.y >> shift });
    } else if (level - tile.z <= MAXIMUM_DESCENT_LEVELS) {
      const factor = 2 ** (level - tile.z);
      for (let dy = 0; dy < factor; dy += 1) {
        for (let dx = 0; dx < factor; dx += 1) {
          candidates.push({ z: level, x: tile.x * factor + dx, y: tile.y * factor + dy });
        }
      }
    }
  }
  return candidates;
}

/**
 * Worker-affinity key: the ancestor at the deepest advertised level not below
 * the tile. Dense regions (deep leaves, the expensive ones) spread across
 * workers while every raster tile of one leaf still lands on the worker that
 * already decoded it.
 */
export function leafAffinityKey(
  tile: SemanticTileAddress,
  availableLevels: readonly number[]
): string {
  const levels = availableLevels.filter((level) => level <= tile.z);
  const level = levels.length > 0 ? Math.max(...levels) : tile.z;
  const shift = tile.z - level;
  return `${level}/${tile.x >> shift}/${tile.y >> shift}`;
}
