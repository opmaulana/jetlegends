/**
 * Distance bands for expensive road *representation*, not road existence.
 *
 * Semantic residency stays broad: every resident tile keeps its cheap ground
 * polyline surface and its glow, so the network is still visible far ahead.
 * Only the costly per-segment metric geometry — near ribbons, shoulders, lane
 * markings — and individual traffic are bounded to the distance where they can
 * actually be resolved.
 *
 * The dense-London probe measured ~89% of metric road triangles and ~86% of
 * traffic streams beyond 4 km, where lane markings are sub-pixel. The lamp
 * system already bounds itself this way and shows zero fixtures past ~8 km;
 * this applies the same idea to the remaining visual classes.
 */

/** Metric ribbons, shoulders and markings are admitted inside this radius. */
export const ROAD_NEAR_DETAIL_ENTER_METERS = 4_000;
/** And retained until this radius, so a tile cannot oscillate on the boundary. */
export const ROAD_NEAR_DETAIL_EXIT_METERS = 5_500;

/**
 * Individual traffic billboards are admitted inside this radius.
 *
 * Stage 1B measured 4.5/6 km against this 6/8 km band: the active stream
 * population fell ~20% (1,710 -> 1,362) with no measurable frame or CPU
 * improvement, because traffic was never a material cost — the visual update
 * is ~0.4 ms/frame amortized and the simulation clock is effectively free.
 * 83% of active streams sit inside 4 km regardless of policy, so tightening
 * only trades visual margin for nothing. Reverted to the wider band.
 *
 * Beyond this radius the road network, its corridor glow and the semantic
 * traffic authority all remain — only the per-vehicle representation stops.
 */
export const ROAD_TRAFFIC_ENTER_METERS = 6_000;
export const ROAD_TRAFFIC_EXIT_METERS = 8_000;

/**
 * Hysteretic band membership.
 *
 * A tile enters on `enterMeters` and only leaves once past `exitMeters`, which
 * at 750 kt is roughly four seconds of travel — long enough that a tile never
 * rebuilds twice for the same crossing.
 */
export function roadVisualBandState(
  distanceMeters: number,
  enterMeters: number,
  exitMeters: number,
  previouslyInside: boolean
): boolean {
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) return previouslyInside;
  return previouslyInside ? distanceMeters <= exitMeters : distanceMeters <= enterMeters;
}

/**
 * Distance from the viewer to the nearest part of a tile.
 *
 * Centre-only distance would hold a large tile's near edge outside the band
 * while the aircraft flies over it, leaving a visible hole in the detailed
 * surface. Subtracting the tile radius admits it as soon as any part is close.
 */
export function distanceToTileMeters(
  distanceToCentreMeters: number,
  tileRadiusMeters: number
): number {
  return Math.max(0, distanceToCentreMeters - Math.max(0, tileRadiusMeters));
}

export function roadNearDetailState(
  distanceToTile: number,
  previouslyInside: boolean
): boolean {
  return roadVisualBandState(
    distanceToTile,
    ROAD_NEAR_DETAIL_ENTER_METERS,
    ROAD_NEAR_DETAIL_EXIT_METERS,
    previouslyInside
  );
}

export function roadTrafficDetailState(
  distanceToTile: number,
  previouslyInside: boolean
): boolean {
  return roadVisualBandState(
    distanceToTile,
    ROAD_TRAFFIC_ENTER_METERS,
    ROAD_TRAFFIC_EXIT_METERS,
    previouslyInside
  );
}


/**
 * Diagnostic arm switch for the counterbalanced Stage 1 A/B.
 *
 * Arm A reproduces pre-Stage-1 behaviour (every resident tile is treated as
 * near detail, as at ca037fd); arm B applies the near-detail band. It lives
 * here rather than in the benchmark because the matrix reloads the page
 * between cells, so the arm has to be re-read from storage on construction —
 * an A/B that changed arm only by editing source could not interleave cell
 * positions, and cell position is a confirmed confounder on this harness.
 */
export const roadNearDetailBand = { enabled: true };

export function readRoadArmFromStorage(): void {
  // Same discipline as the lighting split: the near-detail band is production
  // policy, and only a DEV build may turn it off to reproduce the A/B.
  if (!import.meta.env.DEV) {
    roadNearDetailBand.enabled = true;
    return;
  }
  try {
    const arm = globalThis.localStorage?.getItem("jla.roadArm");
    if (arm === "A") roadNearDetailBand.enabled = false;
    else if (arm === "B") roadNearDetailBand.enabled = true;
  } catch {
    // Storage is unavailable in tests and workers; the default arm stands.
  }
}
