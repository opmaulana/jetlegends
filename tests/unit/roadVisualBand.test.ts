import { describe, expect, it } from "vitest";

import {
  distanceToTileMeters,
  roadNearDetailState,
  roadTrafficDetailState,
  roadVisualBandState,
  ROAD_NEAR_DETAIL_ENTER_METERS,
  ROAD_NEAR_DETAIL_EXIT_METERS,
  ROAD_TRAFFIC_ENTER_METERS,
  ROAD_TRAFFIC_EXIT_METERS
} from "../../src/world/roads/RoadVisualBand";

describe("road visual band admission", () => {
  it("admits a tile once it reaches the enter radius", () => {
    expect(roadNearDetailState(ROAD_NEAR_DETAIL_ENTER_METERS - 1, false)).toBe(true);
    expect(roadNearDetailState(ROAD_NEAR_DETAIL_ENTER_METERS, false)).toBe(true);
    expect(roadNearDetailState(ROAD_NEAR_DETAIL_ENTER_METERS + 1, false)).toBe(false);
  });

  it("retains an admitted tile until the exit radius", () => {
    // Between enter and exit an already-admitted tile must stay admitted.
    for (let d = ROAD_NEAR_DETAIL_ENTER_METERS; d <= ROAD_NEAR_DETAIL_EXIT_METERS; d += 100) {
      expect(roadNearDetailState(d, true)).toBe(true);
    }
    expect(roadNearDetailState(ROAD_NEAR_DETAIL_EXIT_METERS + 1, true)).toBe(false);
  });

  it("does not oscillate across a single boundary crossing", () => {
    // Approach then recede repeatedly across the enter radius only. Without
    // hysteresis this flips on every step and rebuilds the tile each time.
    let inside = false;
    let transitions = 0;
    for (const d of [4100, 3900, 4100, 3900, 4100, 3900]) {
      const next = roadNearDetailState(d, inside);
      if (next !== inside) transitions += 1;
      inside = next;
    }
    expect(transitions).toBe(1);
  });

  it("requires a genuine departure to drop detail", () => {
    let inside = roadNearDetailState(1_000, false);
    expect(inside).toBe(true);
    inside = roadNearDetailState(5_000, inside);
    expect(inside).toBe(true);
    inside = roadNearDetailState(6_000, inside);
    expect(inside).toBe(false);
  });

  it("uses tile bounds rather than centre-only distance", () => {
    // A 3 km-radius tile whose centre is 6 km away still has near edge at 3 km.
    const centre = 6_000;
    const radius = 3_000;
    expect(roadNearDetailState(centre, false)).toBe(false);
    expect(roadNearDetailState(distanceToTileMeters(centre, radius), false)).toBe(true);
  });

  it("clamps tile-bound distance at zero when the viewer is inside the tile", () => {
    expect(distanceToTileMeters(500, 3_000)).toBe(0);
    expect(distanceToTileMeters(0, 0)).toBe(0);
    expect(distanceToTileMeters(1_000, -50)).toBe(1_000);
  });

  it("admits traffic over a wider radius than near detail", () => {
    expect(ROAD_TRAFFIC_ENTER_METERS).toBeGreaterThan(ROAD_NEAR_DETAIL_ENTER_METERS);
    // Band-relative rather than a hardcoded distance: the point is that an
    // approach margin exists between the two bands, not where it happens to sit.
    const between = (ROAD_NEAR_DETAIL_ENTER_METERS + ROAD_TRAFFIC_ENTER_METERS) / 2;
    expect(roadTrafficDetailState(between, false)).toBe(true);
    expect(roadNearDetailState(between, false)).toBe(false);
  });

  it("keeps traffic admitted at least as far out as near detail is retained", () => {
    // Vehicles must not vanish while the detailed ribbon they drive on is still
    // materialized, which would read as traffic disappearing off a clean edge.
    expect(ROAD_TRAFFIC_EXIT_METERS).toBeGreaterThanOrEqual(ROAD_NEAR_DETAIL_EXIT_METERS);
  });

  it("applies hysteresis to the traffic band too", () => {
    expect(roadTrafficDetailState(ROAD_TRAFFIC_ENTER_METERS + 1, false)).toBe(false);
    expect(roadTrafficDetailState(ROAD_TRAFFIC_EXIT_METERS, true)).toBe(true);
    expect(roadTrafficDetailState(ROAD_TRAFFIC_EXIT_METERS + 1, true)).toBe(false);
  });

  it("holds state for non-finite or negative distances instead of flapping", () => {
    expect(roadVisualBandState(Number.NaN, 100, 200, true)).toBe(true);
    expect(roadVisualBandState(Number.NaN, 100, 200, false)).toBe(false);
    expect(roadVisualBandState(-5, 100, 200, true)).toBe(true);
  });

  it("keeps exit radius strictly beyond enter radius for every band", () => {
    expect(ROAD_NEAR_DETAIL_EXIT_METERS).toBeGreaterThan(ROAD_NEAR_DETAIL_ENTER_METERS);
    expect(ROAD_TRAFFIC_EXIT_METERS).toBeGreaterThan(ROAD_TRAFFIC_ENTER_METERS);
  });
});
