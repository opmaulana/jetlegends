import { Cartographic, sampleTerrainMostDetailed, type TerrainProvider } from "cesium";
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
 * Resolve runway threshold heights from the terrain Cesium actually draws.
 *
 * The catalogue publishes elevations in metres above **mean sea level**, while
 * Cesium World Terrain — and therefore `globe.getHeight`, the visible ground,
 * and every screen pixel the player sees — is height above the **WGS84
 * ellipsoid**. The two differ by the local geoid undulation: about -33 m at
 * JFK and about -45 m in the Khumbu valley. Feeding catalogue MSL into a
 * renderer that means ellipsoidal height parks the aeroplane tens of metres off
 * the ground, which is why Lukla spawned the jet hovering above its own strip.
 *
 * Rather than carry a geoid model, take the heights from the source of truth:
 * sample the terrain provider at the thresholds. Whatever datum, tiling and
 * resampling Cesium applies is then baked into the numbers by construction, so
 * the surface the wheels touch and the surface the camera sees cannot drift
 * apart.
 *
 * `sampleTerrainMostDetailed` is used rather than `globe.getHeight` because it
 * fetches the tiles it needs. `globe.getHeight` only reads tiles already
 * resident, and returns `undefined` mid-teleport — exactly when the spawn
 * height is being chosen.
 */
export async function resolveAirportElevations(
  terrainProvider: TerrainProvider,
  airport: AirportCatalogEntry
): Promise<AirportElevationFix | null> {
  const runways = airport.runways ?? [];
  // Index 0 is the airport reference point; thresholds follow in pairs.
  const samples: Cartographic[] = [
    Cartographic.fromDegrees(airport.longitude, airport.latitude)
  ];
  for (const runway of runways) {
    samples.push(Cartographic.fromDegrees(runway.leLon, runway.leLat));
    samples.push(Cartographic.fromDegrees(runway.heLon, runway.heLat));
  }

  let sampled: Cartographic[];
  try {
    sampled = await sampleTerrainMostDetailed(terrainProvider, samples);
  } catch (error) {
    // A terrain fetch failure must not block the teleport. The caller keeps its
    // catalogue elevations, which are wrong by the geoid offset but finite.
    console.warn(`Terrain sampling failed for ${airport.icao}; using catalogue elevations.`, error);
    return null;
  }

  const fieldHeight = sampled[0]?.height;
  if (!Number.isFinite(fieldHeight)) return null;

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

  return { fieldHeight: fieldHeight as number, runways: fixes };
}
