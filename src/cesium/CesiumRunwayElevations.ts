import { Cartographic } from "cesium";
import type { AirportCatalogEntry } from "../data/AirportCatalog";

/** Threshold heights expressed in the same datum Cesium renders terrain in. */
export interface RunwayElevationFix {
  /** Catalogue runway id, e.g. "06/24" — the key used to match a runway. */
  id: string;
  leHeight: number;
  heHeight: number;
}

export interface AirportElevationFix {
  /** Height under the airport reference point, for the airfield plateau. */
  fieldHeight: number;
  runways: Map<string, RunwayElevationFix>;
}

/**
 * Successful surveys are stable geographic data, so keep them across Game
 * instances. Development hot reloads can replace a viewer while a surface
 * request is still resolving and return an array with no heights. Letting that
 * empty response
 * overwrite the first good survey moves JFK's collision runway from roughly
 * -30 m ellipsoid height to its +4 m catalogue MSL height — a 34 m / 111 ft
 * invisible platform above the runway the player can see.
 */
const elevationCache = new Map<string, AirportElevationFix>();
const TERRAIN_SAMPLE_ATTEMPTS = 2;

/** One selected world's height surface; no second provider is initialized. */
export interface CesiumSurfaceSampler {
  /** Separates cached heights from other world sources. */
  key: string;
  sampleMostDetailed(positions: Cartographic[]): Promise<Cartographic[]>;
  getHeight(position: Cartographic): number | undefined;
}

function cloneFix(fix: AirportElevationFix): AirportElevationFix {
  return {
    fieldHeight: fix.fieldHeight,
    runways: new Map(
      [...fix.runways].map(([id, runway]) => [id, { ...runway }])
    )
  };
}

function terrainSamples(airport: AirportCatalogEntry): Cartographic[] {
  const samples: Cartographic[] = [
    Cartographic.fromDegrees(airport.longitude, airport.latitude)
  ];
  for (const runway of airport.runways ?? []) {
    samples.push(Cartographic.fromDegrees(runway.leLon, runway.leLat));
    samples.push(Cartographic.fromDegrees(runway.heLon, runway.heLat));
  }
  return samples;
}

/**
 * Resolve runway threshold heights from the selected surface Cesium draws.
 *
 * The catalogue publishes elevations in metres above **mean sea level**, while
 * Cesium surfaces — including World Terrain and Google Photorealistic 3D Tiles
 * — use height above the **WGS84 ellipsoid**. The two differ from catalogue MSL
 * by the local geoid undulation: about -33 m at
 * JFK and about -45 m in the Khumbu valley. Feeding catalogue MSL into a
 * renderer that means ellipsoidal height parks the aeroplane tens of metres off
 * the ground, which is why Lukla spawned the jet hovering above its own strip.
 *
 * Rather than carry a geoid model, take the heights from the source of truth:
 * sample the active source at the thresholds. Whatever datum, tiling and
 * resampling it applies is then baked into the numbers by construction, so
 * the surface the wheels touch and the surface the camera sees cannot drift
 * apart.
 *
 * The source's most-detailed sampler is used rather than its synchronous height
 * lookup because it fetches the tiles it needs. Synchronous lookups only read
 * resident tiles and may return `undefined` mid-teleport — exactly when the
 * spawn height is being chosen.
 */
export async function resolveAirportElevations(
  surface: CesiumSurfaceSampler,
  airport: AirportCatalogEntry
): Promise<AirportElevationFix | null> {
  const cacheKey = `${surface.key}:${airport.id}`;
  const cached = elevationCache.get(cacheKey);
  if (cached) return cloneFix(cached);

  const runways = airport.runways ?? [];
  let lastError: unknown;

  for (let attempt = 0; attempt < TERRAIN_SAMPLE_ATTEMPTS; attempt += 1) {
    let sampled: Cartographic[];
    try {
      // Recreate the Cartographics because Cesium fills their `height` fields
      // in place. Reusing a half-filled failed attempt can make stale heights
      // look like a complete second response.
      sampled = await surface.sampleMostDetailed(terrainSamples(airport));
    } catch (error) {
      lastError = error;
      continue;
    }

    const fieldHeight = sampled[0]?.height;
    if (!Number.isFinite(fieldHeight)) continue;

    const fixes = new Map<string, RunwayElevationFix>();
    for (let index = 0; index < runways.length; index += 1) {
      const leHeight = sampled[1 + index * 2]?.height;
      const heHeight = sampled[2 + index * 2]?.height;
      // Terrain tiles have holes over some water bodies and at dataset seams;
      // a runway with a missing threshold keeps its catalogue pair instead of
      // grading toward NaN.
      if (!Number.isFinite(leHeight) || !Number.isFinite(heHeight)) continue;
      fixes.set(runways[index].id, { id: runways[index].id, leHeight, heHeight });
    }

    const result = { fieldHeight: fieldHeight as number, runways: fixes };
    elevationCache.set(cacheKey, cloneFix(result));
    return result;
  }

  // A terrain fetch failure must not block the teleport. The caller retains a
  // usable fallback airport, and a later install can retry the survey.
  console.warn(`Terrain sampling failed for ${airport.icao}; using fallback elevations.`, lastError);
  return null;
}
