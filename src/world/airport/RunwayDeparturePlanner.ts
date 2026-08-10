import { headingToRenderYaw } from "../GeoCoordinates";
import type { AirportRunwaySite } from "./AirportRegistry";

export interface RunwayDeparturePlan {
  runway: AirportRunwaySite;
  reversed: boolean;
  heading: number;
  startX: number;
  startZ: number;
  minimumClearance: number;
}

/** Terrain samples beyond the departure threshold, in metres. */
const DEPARTURE_SAMPLES = [100, 300, 750, 1_500, 3_000] as const;

/**
 * Choose a safe takeoff direction from surveyed runway geometry.
 *
 * A runway's two directions are not operationally interchangeable in mountain
 * terrain. Lukla 06 climbs uphill into a mountain wall, while reciprocal 24
 * descends toward the valley. Catalogue endpoint order describes geometry; it
 * must never be treated as an instruction to launch LE -> HE.
 */
export function planRunwayDeparture(
  runways: readonly AirportRunwaySite[],
  terrainHeightAt: (x: number, z: number) => number
): RunwayDeparturePlan {
  if (runways.length === 0) throw new Error("Cannot plan a departure without a runway");

  let best: (RunwayDeparturePlan & { score: number }) | null = null;
  for (const runway of runways) {
    // `runway.heading` is a compass bearing; the axis it projects along is in
    // render space, where +X is west. Without the conversion the axis comes out
    // mirrored and the "threshold" lands somewhere across the airfield.
    const yaw = headingToRenderYaw(runway.heading);
    const axisX = Math.sin(yaw);
    const axisZ = Math.cos(yaw);
    const half = runway.length / 2;
    const leX = runway.x - axisX * half;
    const leZ = runway.z - axisZ * half;
    const heX = runway.x + axisX * half;
    const heZ = runway.z + axisZ * half;

    for (const reversed of [false, true]) {
      const forwardX = reversed ? -axisX : axisX;
      const forwardZ = reversed ? -axisZ : axisZ;
      const startEndX = reversed ? heX : leX;
      const startEndZ = reversed ? heZ : leZ;
      const departureX = reversed ? leX : heX;
      const departureZ = reversed ? leZ : heZ;
      // Short mountain strips need almost all declared pavement. Large fields
      // can leave more threshold margin without compromising the takeoff roll.
      const inset = Math.min(90, Math.max(22, runway.length * 0.08));
      const startX = startEndX + forwardX * inset;
      const startZ = startEndZ + forwardZ * inset;
      const departureElevation = terrainHeightAt(departureX, departureZ);

      let minimumClearance = Number.POSITIVE_INFINITY;
      for (const distance of DEPARTURE_SAMPLES) {
        const ground = terrainHeightAt(
          departureX + forwardX * distance,
          departureZ + forwardZ * distance
        );
        // A modest 7% climb model plus wheel/airframe clearance. We compare
        // directions rather than declaring the route legally obstacle-free.
        const plannedAltitude = departureElevation + 15 + distance * 0.07;
        minimumClearance = Math.min(minimumClearance, plannedAltitude - ground);
      }

      const startElevation = reversed ? runway.heElevation : runway.leElevation;
      const endElevation = reversed ? runway.leElevation : runway.heElevation;
      const downhillGain = startElevation - endElevation;
      // Terrain clearance dominates. Runway length breaks near-ties; downhill
      // slope resolves mountain strips whose coarse DEM cannot see a close wall.
      const score = minimumClearance * 10 + Math.min(4_500, runway.length) * 0.08
        + downhillGain * 3;
      const candidate = {
        runway,
        reversed,
        heading: normalizeHeading(reversed ? runway.heading + Math.PI : runway.heading),
        startX,
        startZ,
        minimumClearance,
        score
      };
      if (!best || candidate.score > best.score) best = candidate;
    }
  }

  return best!;
}

function normalizeHeading(heading: number): number {
  const circle = Math.PI * 2;
  return ((heading % circle) + circle) % circle;
}
