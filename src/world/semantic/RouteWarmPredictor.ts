import {
  geodesicDistanceMeters,
  neighboringTiles,
  semanticTileKey,
  webMercatorTileFor,
  type SemanticTileAddress
} from "./SemanticWorld";

/**
 * Priority tiers for route-ahead warming.
 *
 * P0 is the only tier the aircraft is actually inside; everything else is a bet
 * about where it will be. The tiers exist so a bounded warm budget is spent
 * nearest-first: running out of budget must degrade the far lookahead, never the
 * ground under the player.
 */
export type RouteWarmTier = "P0" | "P1" | "P2" | "P3";

export const ROUTE_WARM_TIERS = ["P0", "P1", "P2", "P3"] as const;

export interface RouteWarmDemand {
  address: SemanticTileAddress;
  tier: RouteWarmTier;
  /** Great-circle metres from the aircraft to this tile's sample point. */
  distanceMeters: number;
}

export interface RouteWarmState {
  latitude: number;
  longitude: number;
  /** Ground speed in m/s. Zero on the ramp, which is a normal state. */
  groundSpeedMetersPerSecond: number;
  /** True heading in degrees, used only when there is no destination. */
  headingDegrees?: number;
  destinationLatitude?: number;
  destinationLongitude?: number;
}

export interface RouteWarmOptions {
  zoom: number;
  /** Ring radius in tiles for the aircraft's own near-field. */
  nearFieldRadius?: number;
  /** Ring radius in tiles applied at each forward horizon sample. */
  corridorRadius?: number;
  /** Seconds ahead for the P1/P2/P3 samples. */
  horizonsSeconds?: readonly [number, number, number];
  /** Hard ceiling on demanded addresses per evaluation. */
  maximumDemand?: number;
  /**
   * Speed below which forward prediction is suppressed entirely. On the ramp a
   * heading with no speed predicts a corridor the aircraft may never fly, and
   * warming it would spend the whole budget before the player has moved.
   */
  minimumPredictiveSpeed?: number;
}

const EARTH_RADIUS_METERS = 6_371_008.8;
const DEGREES = Math.PI / 180;

/** Point at `distanceMeters` along the great circle from origin to destination. */
export function interpolateGeodesic(
  fromLatitude: number,
  fromLongitude: number,
  toLatitude: number,
  toLongitude: number,
  fraction: number
): { latitude: number; longitude: number } {
  const φ1 = fromLatitude * DEGREES;
  const λ1 = fromLongitude * DEGREES;
  const φ2 = toLatitude * DEGREES;
  const λ2 = toLongitude * DEGREES;
  const Δφ = φ2 - φ1;
  const Δλ = λ2 - λ1;
  const a =
    Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  const δ = 2 * Math.asin(Math.min(1, Math.sqrt(a)));
  if (δ === 0) return { latitude: fromLatitude, longitude: fromLongitude };
  const A = Math.sin((1 - fraction) * δ) / Math.sin(δ);
  const B = Math.sin(fraction * δ) / Math.sin(δ);
  const x = A * Math.cos(φ1) * Math.cos(λ1) + B * Math.cos(φ2) * Math.cos(λ2);
  const y = A * Math.cos(φ1) * Math.sin(λ1) + B * Math.cos(φ2) * Math.sin(λ2);
  const z = A * Math.sin(φ1) + B * Math.sin(φ2);
  return {
    latitude: Math.atan2(z, Math.hypot(x, y)) / DEGREES,
    longitude: Math.atan2(y, x) / DEGREES
  };
}

/** Dead-reckoned position after `seconds` on the current heading. */
function projectHeading(
  latitude: number,
  longitude: number,
  headingDegrees: number,
  distanceMeters: number
): { latitude: number; longitude: number } {
  const δ = distanceMeters / EARTH_RADIUS_METERS;
  const θ = headingDegrees * DEGREES;
  const φ1 = latitude * DEGREES;
  const λ1 = longitude * DEGREES;
  const φ2 = Math.asin(
    Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ)
  );
  const λ2 =
    λ1 +
    Math.atan2(
      Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
      Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2)
    );
  return { latitude: φ2 / DEGREES, longitude: (((λ2 / DEGREES + 540) % 360) - 180) };
}

/**
 * Bounded route-ahead tile demand from navigation state that already exists.
 *
 * This is deliberately not a flight-management system: there is no waypoint
 * graph, no airway database and no lateral-navigation model, because the
 * repository has none and inventing one would be a far larger change than the
 * streaming problem actually requires. Destination-geodesic plus current
 * velocity is enough to keep the world ahead of the aircraft, and when the
 * player deviates the next evaluation simply re-derives from where they now are.
 */
export function computeRouteWarmDemand(
  state: RouteWarmState,
  options: RouteWarmOptions
): RouteWarmDemand[] {
  const {
    zoom,
    nearFieldRadius = 1,
    corridorRadius = 1,
    horizonsSeconds = [300, 900, 1800],
    maximumDemand = 192,
    minimumPredictiveSpeed = 15
  } = options;

  const demand: RouteWarmDemand[] = [];
  const seen = new Set<string>();
  const push = (address: SemanticTileAddress, tier: RouteWarmTier, sampleDistance: number) => {
    const key = semanticTileKey(address);
    if (seen.has(key)) return; // nearest tier wins: tiers are visited in order
    seen.add(key);
    demand.push({ address, tier, distanceMeters: sampleDistance });
  };

  const here = webMercatorTileFor(state.latitude, state.longitude, zoom);
  for (const address of neighboringTiles(here, nearFieldRadius)) push(address, "P0", 0);

  const hasDestination =
    Number.isFinite(state.destinationLatitude) && Number.isFinite(state.destinationLongitude);
  const speed = state.groundSpeedMetersPerSecond;

  if (speed >= minimumPredictiveSpeed) {
    const totalToDestination = hasDestination
      ? geodesicDistanceMeters(
          state.latitude,
          state.longitude,
          state.destinationLatitude as number,
          state.destinationLongitude as number
        )
      : Number.POSITIVE_INFINITY;

    const tiers: RouteWarmTier[] = ["P1", "P2", "P3"];
    horizonsSeconds.forEach((seconds, index) => {
      const reach = Math.min(speed * seconds, totalToDestination);
      // Forward samples follow the track the aircraft is actually flying, not a
      // straight line to the destination. Real routes are not great circles —
      // the certified London->Rotterdam corridor runs via the Dover Strait and
      // Brussels — so a destination-geodesic sample would warm open sea the
      // aircraft never crosses while the ground it is about to reach stays cold.
      // Heading is re-read every evaluation, so a turn corrects within seconds.
      const sample = Number.isFinite(state.headingDegrees)
        ? projectHeading(
            state.latitude,
            state.longitude,
            state.headingDegrees as number,
            reach
          )
        : interpolateGeodesic(
            state.latitude,
            state.longitude,
            (state.destinationLatitude ?? state.latitude) as number,
            (state.destinationLongitude ?? state.longitude) as number,
            hasDestination ? Math.min(1, reach / Math.max(1, totalToDestination)) : 0
          );
      const centre = webMercatorTileFor(sample.latitude, sample.longitude, zoom);
      // The corridor widens with lookahead: a 30-minute prediction carries far
      // more lateral uncertainty than a 5-minute one.
      const radius = corridorRadius + index;
      for (const address of neighboringTiles(centre, radius)) {
        push(address, tiers[index], Math.min(reach, totalToDestination));
      }
    });
  }

  if (hasDestination) {
    const destination = webMercatorTileFor(
      state.destinationLatitude as number,
      state.destinationLongitude as number,
      zoom
    );
    const distance = geodesicDistanceMeters(
      state.latitude,
      state.longitude,
      state.destinationLatitude as number,
      state.destinationLongitude as number
    );
    for (const address of neighboringTiles(destination, nearFieldRadius)) {
      push(address, "P3", distance);
    }
  }

  // Nearest-first within tier order, then truncate. Truncation therefore always
  // sheds the farthest speculative work rather than anything underneath.
  const rank: Record<RouteWarmTier, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  demand.sort(
    (a, b) => rank[a.tier] - rank[b.tier] || a.distanceMeters - b.distanceMeters
  );
  return demand.slice(0, maximumDemand);
}
