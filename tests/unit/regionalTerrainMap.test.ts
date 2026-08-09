import { describe, expect, it } from "vitest";
import {
  buildRegionalTerrainSnapshot,
  projectMiniMapTraffic,
  regionalMapDestination
} from "../../src/ui/RegionalTerrainMap";

describe("regional terrain mini-map", () => {
  it("vectorises boundaries from the selected surface samples", () => {
    const snapshot = buildRegionalTerrainSnapshot(
      40.64,
      -73.78,
      (latitude, longitude) => (latitude - 40.64) * 18_000 + (longitude + 73.78) * 9_000,
      30_000,
      9
    );
    expect(snapshot.minElevation).toBeLessThan(0);
    expect(snapshot.maxElevation).toBeGreaterThan(0);
    expect(snapshot.contours.length).toBeGreaterThan(2);
    expect(snapshot.contours.some((contour) => contour.shoreline)).toBe(true);
    expect(snapshot.contours.every((contour) => contour.path.startsWith("M"))).toBe(true);
  });

  it("pins distant destinations to the local map edge across the dateline", () => {
    const point = regionalMapDestination(
      { latitude: 35, longitude: 179.8 },
      { latitude: 35.2, longitude: -179.4 },
      20_000
    );
    expect(point.inside).toBe(false);
    expect(point.x).toBeGreaterThan(50);
    expect(point.x).toBeLessThanOrEqual(93);
  });
});

describe("minimap traffic", () => {
  const centre = { latitude: 40.64, longitude: -73.78 };
  const contact = (overrides: Partial<{
    id: string;
    callsign: string;
    latitude: number;
    longitude: number;
    headingDeg: number;
    onGround: boolean;
    track: number[][];
  }> = {}) => ({
    id: "a1",
    callsign: "UAL123",
    latitude: 40.66,
    longitude: -73.78,
    headingDeg: 90,
    onGround: false,
    track: [] as number[][],
    ...overrides
  });

  it("places nearby aircraft on the map with their callsign and track", () => {
    const placed = projectMiniMapTraffic([contact()], centre, 30_000);
    expect(placed).toHaveLength(1);
    expect(placed[0].label).toBe("UAL123");
    expect(placed[0].headingDeg).toBe(90);
    // Due north of the player: above centre on a north-up map.
    expect(placed[0].y).toBeLessThan(50);
    expect(placed[0].x).toBeCloseTo(50, 1);
  });

  it("drops traffic outside the mapped radius instead of pinning it to the rim", () => {
    // regionalMapDestination clamps distant points to the edge, which would
    // otherwise ring the map with contacts that are nowhere near the player.
    const faraway = contact({ id: "far", latitude: 44.0 });
    expect(projectMiniMapTraffic([faraway], centre, 30_000)).toHaveLength(0);
  });

  it("labels only the closest few so the map stays readable", () => {
    const crowd = Array.from({ length: 8 }, (_, index) =>
      contact({ id: `ac${index}`, callsign: `FLT${index}`, latitude: 40.64 + index * 0.01 })
    );
    const placed = projectMiniMapTraffic(crowd, centre, 30_000);
    expect(placed.length).toBeGreaterThan(4);
    expect(placed.filter((entry) => entry.label !== "")).toHaveLength(4);
  });

  it("distinguishes aircraft on the ground from airborne traffic", () => {
    const placed = projectMiniMapTraffic([contact({ onGround: true })], centre, 30_000);
    expect(placed[0].onGround).toBe(true);
  });

  it("draws each contact's recent ground track as a map polyline", () => {
    const withTrack = contact({
      track: [
        [40.60, -73.78],
        [40.62, -73.78],
        [40.64, -73.78]
      ]
    });
    const placed = projectMiniMapTraffic([withTrack], centre, 30_000);
    expect(placed[0].trackPath).toMatch(/^M[\d.]+ [\d.]+L/);
    // One segment per in-range breadcrumb, plus the closing leg to the
    // aircraft's current position.
    expect(placed[0].trackPath.match(/L/g)).toHaveLength(3);
  });

  it("does not draw a track from a single point or an empty history", () => {
    expect(projectMiniMapTraffic([contact({ track: [] })], centre, 30_000)[0].trackPath).toBe("");
    expect(
      projectMiniMapTraffic([contact({ track: [[40.64, -73.78]] })], centre, 30_000)[0].trackPath
    ).toBe("");
  });

  it("drops track points that fall outside the mapped area", () => {
    // A contact that has flown in from far away keeps only the part of its
    // track that is actually on the map, rather than pinning old points to the
    // rim and drawing a line to nowhere.
    const arriving = contact({
      track: [
        [44.0, -73.78],
        [43.0, -73.78],
        [40.63, -73.78],
        [40.65, -73.78]
      ]
    });
    const path = projectMiniMapTraffic([arriving], centre, 30_000)[0].trackPath;
    expect(path.match(/L/g)).toHaveLength(2);
  });
});
