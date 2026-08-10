/**
 * What a live aircraft is probably *doing*, and — separately — where it is
 * actually going, if anybody has told us.
 *
 * ## The distinction this file exists to protect
 *
 * An OpenSky state vector contains no route. It has never contained a route. It
 * is a position, a track, a speed and a climb rate, and nothing in it says
 * "JFK → LAX". The temptation is to look at an aeroplane climbing out over Long
 * Island and label it a JFK departure bound for the west coast, because that is
 * usually true and it reads well on a HUD. It is also a fabrication, and the
 * one time it is wrong it is wrong in a way the player can check.
 *
 * So this module keeps two things apart:
 *
 *  - **Phase** — inferred, probabilistic, and clearly labelled as such. Derived
 *    from altitude, vertical rate, speed and airport proximity. "Climbing out,
 *    probably from somewhere near JFK" is an honest statement about geometry.
 *  - **Route** — never inferred. It arrives from a `TrafficRouteProvider` or it
 *    does not exist. `null` is a perfectly good answer and is the default.
 *
 * A future flight-plan feed can populate the second without touching the first.
 */

import type { TrafficStateVector } from "./TrafficProvider";

/** A geodetic airport reference, enough for proximity reasoning. */
export interface AirportReference {
  icao: string;
  latitudeDeg: number;
  longitudeDeg: number;
  elevationMeters: number;
}

/**
 * Flight phase, inferred from kinematics. Probabilistic by construction.
 */
export type TrafficPhase =
  | "ground"
  | "departure"
  | "climb"
  | "cruise"
  | "descent"
  | "approach"
  | "unknown";

export interface TrafficPhaseEstimate {
  phase: TrafficPhase;
  /** 0..1. How much the geometry actually supports this label. */
  confidence: number;
  /**
   * Nearest airport within the proximity radius, if any.
   *
   * Explicitly *not* an origin or a destination. It is the field the aircraft
   * happens to be near, which during a departure is usually the origin and
   * during an approach is usually the destination — "usually" being exactly why
   * this is not called `origin`.
   */
  nearestAirport: AirportReference | null;
  nearestAirportMeters: number;
}

/**
 * A filed route, from a provider that actually has one.
 *
 * Nothing in this codebase synthesises a value of this type. It exists so that
 * when a real flight-plan source is wired up there is somewhere truthful to put
 * its output, and so that consumers can be written against it now.
 */
export interface TrafficRouteIntent {
  id: string;
  originIcao: string | null;
  destinationIcao: string | null;
  /** Provider that asserted this, for display and for blame. */
  source: string;
}

/**
 * Deliberately separate from `TrafficProvider`.
 *
 * State vectors and flight plans are different feeds with different coverage,
 * different latency and different licensing. Conflating them is what leads to
 * inventing the half that is missing.
 */
export interface TrafficRouteProvider {
  readonly name: string;
  /** Null when this provider has nothing for that aircraft. Very common. */
  routeFor(id: string): TrafficRouteIntent | null;
}

/** The null provider, and the default: no route data available. */
export const NO_ROUTE_PROVIDER: TrafficRouteProvider = {
  name: "none",
  routeFor: () => null
};

const METERS_PER_DEGREE_LAT = 111_320;
/** Beyond this an airport tells us nothing about what the aircraft is doing. */
const PROXIMITY_METERS = 40_000;
/** Above this height AGL, terminal-area reasoning stops applying. */
const TERMINAL_CEILING_METERS = 3_000;
/** Below this vertical rate an aircraft counts as level. */
const LEVEL_RATE_MPS = 1.5;
/** Above this altitude an aircraft is in the cruise regardless of anything. */
const CRUISE_FLOOR_METERS = 7_500;

function distanceMeters(
  latA: number,
  lonA: number,
  latB: number,
  lonB: number
): number {
  const cosLat = Math.max(0.05, Math.cos((latA * Math.PI) / 180));
  const north = (latA - latB) * METERS_PER_DEGREE_LAT;
  const east = (lonA - lonB) * METERS_PER_DEGREE_LAT * cosLat;
  return Math.hypot(north, east);
}

/** Nearest airport within `PROXIMITY_METERS`, or null. */
export function nearestAirport(
  latitudeDeg: number,
  longitudeDeg: number,
  airports: readonly AirportReference[]
): { airport: AirportReference; meters: number } | null {
  let best: AirportReference | null = null;
  let bestMeters = PROXIMITY_METERS;
  for (const airport of airports) {
    const meters = distanceMeters(
      latitudeDeg,
      longitudeDeg,
      airport.latitudeDeg,
      airport.longitudeDeg
    );
    if (meters < bestMeters) {
      best = airport;
      bestMeters = meters;
    }
  }
  return best ? { airport: best, meters: bestMeters } : null;
}

/**
 * Classify what an aircraft appears to be doing.
 *
 * Confidence is genuinely graded rather than decorative: a level aircraft at
 * FL350 is a cruise with high confidence, while one at 2 000 m with no reported
 * vertical rate and no airport nearby is honestly `unknown`.
 */
export function classifyPhase(
  sample: TrafficStateVector,
  airports: readonly AirportReference[] = []
): TrafficPhaseEstimate {
  const near = nearestAirport(sample.latitudeDeg, sample.longitudeDeg, airports);
  const nearestRef = near?.airport ?? null;
  const nearestMeters = near?.meters ?? Number.POSITIVE_INFINITY;

  const base: Omit<TrafficPhaseEstimate, "phase" | "confidence"> = {
    nearestAirport: nearestRef,
    nearestAirportMeters: nearestMeters
  };

  if (sample.onGround) {
    return { ...base, phase: "ground", confidence: 0.95 };
  }

  // Without altitude there is nothing to reason about vertically, and every
  // label below depends on altitude. Say so rather than guessing.
  if (!sample.altitudeReported) {
    return { ...base, phase: "unknown", confidence: 0 };
  }

  const fieldElevation = nearestRef?.elevationMeters ?? 0;
  const heightAboveField = sample.altitudeMeters - fieldElevation;
  const rate = sample.verticalRateReported ? sample.verticalRateMps : 0;
  const climbing = rate > LEVEL_RATE_MPS;
  const descending = rate < -LEVEL_RATE_MPS;

  // High and level is a cruise, and no airport proximity changes that — an
  // aeroplane at FL350 over an airport is overflying it.
  if (sample.altitudeMeters > CRUISE_FLOOR_METERS && !climbing && !descending) {
    return { ...base, phase: "cruise", confidence: 0.9 };
  }

  const inTerminalArea =
    nearestRef !== null
    && nearestMeters < PROXIMITY_METERS
    && heightAboveField < TERMINAL_CEILING_METERS;

  if (climbing) {
    if (inTerminalArea) {
      // Close to a field and climbing away from it. That the field is the
      // origin is likely, not certain — hence the confidence, and hence the
      // fact that this returns a phase rather than an origin.
      return { ...base, phase: "departure", confidence: 0.75 };
    }
    return { ...base, phase: "climb", confidence: 0.7 };
  }

  if (descending) {
    if (inTerminalArea) {
      return { ...base, phase: "approach", confidence: 0.75 };
    }
    return { ...base, phase: "descent", confidence: 0.7 };
  }

  if (sample.altitudeMeters > CRUISE_FLOOR_METERS) {
    return { ...base, phase: "cruise", confidence: 0.8 };
  }

  // Level, low, and not obviously in anybody's terminal area. This is a real
  // ambiguity — general aviation, a hold, a level-off mid-climb — and the
  // honest answer is that we do not know.
  if (!sample.verticalRateReported) {
    return { ...base, phase: "unknown", confidence: 0 };
  }
  return { ...base, phase: "cruise", confidence: 0.35 };
}

/**
 * Whether the airborne traffic layer should carry this contact at all.
 *
 * The airborne world is not the place for parked aeroplanes. Surveillance feeds
 * are full of aircraft sitting on stands and taxiways, and rendering them fills
 * the field with static models that the player flies straight through — while
 * contributing nothing, because a parked aeroplane is not traffic.
 *
 * The test is deliberately conservative in one direction: an aircraft that is
 * moving at takeoff speed is kept even while its `onGround` flag is still set,
 * so a genuine departure becomes visible as it rotates rather than popping into
 * existence a hundred feet up.
 */
export function isAirborneTraffic(sample: TrafficStateVector): boolean {
  if (!sample.onGround) {
    // Airborne per the feed, but a "flying" aircraft reporting near-zero speed
    // just above a field is a surveillance artefact, not an aeroplane.
    if (sample.velocityReported && sample.groundSpeedMps < 15) return false;
    return true;
  }
  // On the ground: keep only what is plausibly rotating. 50 m/s ≈ 97 kt, below
  // any airliner's rotation speed and above any taxi speed.
  return sample.velocityReported && sample.groundSpeedMps >= 50;
}
