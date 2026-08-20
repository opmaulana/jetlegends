import { describe, expect, it } from "vitest";

import { roadAwareFallbackBuildings } from "../../src/world/buildings/RoadAwareBuildingFallback";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingSemantics";
import type { RoadGraphTile } from "../../src/world/roads/RoadGraph";

interface Vec {
  x: number;
  y: number;
}

/**
 * Independent convex separating-axis test, written from scratch so that the
 * admission proof does not rely on the predicate under test.
 */
function convexOverlapSat(a: readonly Vec[], b: readonly Vec[]): boolean {
  const axesOf = (poly: readonly Vec[]): Vec[] => {
    const axes: Vec[] = [];
    for (let index = 0; index < poly.length; index += 1) {
      const current = poly[index];
      const next = poly[(index + 1) % poly.length];
      const edgeX = next.x - current.x;
      const edgeY = next.y - current.y;
      const length = Math.hypot(edgeX, edgeY);
      if (length < 1e-9) continue;
      axes.push({ x: -edgeY / length, y: edgeX / length });
    }
    return axes;
  };
  const project = (poly: readonly Vec[], axis: Vec) => {
    let minimum = Infinity;
    let maximum = -Infinity;
    for (const point of poly) {
      const value = point.x * axis.x + point.y * axis.y;
      minimum = Math.min(minimum, value);
      maximum = Math.max(maximum, value);
    }
    return { minimum, maximum };
  };
  for (const axis of [...axesOf(a), ...axesOf(b)]) {
    const pa = project(a, axis);
    const pb = project(b, axis);
    // Strict separation only; touching is not treated as separated.
    if (pa.maximum < pb.minimum - 1e-9 || pb.maximum < pa.minimum - 1e-9) return false;
  }
  return true;
}

function toPlane(
  points: readonly { latitude: number; longitude: number }[],
  origin: { latitude: number; longitude: number }
): Vec[] {
  const cosLatitude = Math.max(0.05, Math.cos((origin.latitude * Math.PI) / 180));
  const unique = points.slice(
    0,
    points.length > 1 &&
      points[0].latitude === points[points.length - 1].latitude &&
      points[0].longitude === points[points.length - 1].longitude
      ? points.length - 1
      : points.length
  );
  return unique.map((point) => ({
    x: (point.longitude - origin.longitude) * 111_320 * cosLatitude,
    y: (point.latitude - origin.latitude) * 110_540
  }));
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function roadTile(segmentCount: number, roadClass: string, seed = 7): RoadGraphTile {
  const random = seeded(seed);
  const segments = [];
  for (let index = 0; index < segmentCount; index += 1) {
    const baseLatitude = 51.47 + index * 0.0015;
    const baseLongitude = -0.45 + index * 0.0011;
    segments.push({
      id: `seg-${index}`,
      roadClass,
      connectorRefs: [],
      levelRules: [],
      geometry: [
        { latitude: baseLatitude, longitude: baseLongitude },
        {
          latitude: baseLatitude + 0.004 + random() * 0.001,
          longitude: baseLongitude + 0.003 + random() * 0.001
        }
      ]
    });
  }
  return { segments, connectors: [] } as unknown as RoadGraphTile;
}

function realBuilding(id: string, latitude: number, longitude: number, size = 0.00012) {
  return {
    id,
    archetype: "residential",
    sources: [],
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { latitude, longitude },
            { latitude: latitude + size, longitude },
            { latitude: latitude + size, longitude: longitude + size },
            { latitude, longitude: longitude + size },
            { latitude, longitude }
          ]
        }
      ]
    }
  } as unknown as SemanticBuilding;
}

function population(count: number, seed = 11): SemanticBuilding[] {
  const random = seeded(seed);
  const out: SemanticBuilding[] = [];
  for (let index = 0; index < count; index += 1) {
    out.push(realBuilding(`real-${index}`, 51.468 + random() * 0.03, -0.452 + random() * 0.03));
  }
  return out;
}

describe("corrected generator admissions are geometrically legitimate", () => {
  for (const [name, count] of [
    ["sparse", 50],
    ["dense", 4_000],
    ["very dense", 20_000]
  ] as [string, number][]) {
    it(`admits no building overlapping an authoritative footprint (${name})`, () => {
      const tile = roadTile(8, "residential");
      const buildings = population(count, 23);
      const generated = roadAwareFallbackBuildings(tile, {
        populationDensity: 4_000,
        realBuildingCount: buildings.length,
        realBuildings: buildings,
        maximumBuildings: 96,
        placementAllowed: () => true
      } as never);

      for (const candidate of generated) {
        const outer = candidate.footprint.polygons[0].outer;
        const origin = outer[0];
        const candidatePlane = toPlane(outer, origin);
        for (const real of buildings) {
          for (const polygon of real.footprint.polygons) {
            // Cheap geographic bbox skip, then the independent exact test.
            let minLat = Infinity;
            let maxLat = -Infinity;
            let minLon = Infinity;
            let maxLon = -Infinity;
            for (const point of polygon.outer) {
              minLat = Math.min(minLat, point.latitude);
              maxLat = Math.max(maxLat, point.latitude);
              minLon = Math.min(minLon, point.longitude);
              maxLon = Math.max(maxLon, point.longitude);
            }
            let cMinLat = Infinity;
            let cMaxLat = -Infinity;
            let cMinLon = Infinity;
            let cMaxLon = -Infinity;
            for (const point of outer) {
              cMinLat = Math.min(cMinLat, point.latitude);
              cMaxLat = Math.max(cMaxLat, point.latitude);
              cMinLon = Math.min(cMinLon, point.longitude);
              cMaxLon = Math.max(cMaxLon, point.longitude);
            }
            if (
              maxLat < cMinLat ||
              cMaxLat < minLat ||
              maxLon < cMinLon ||
              cMaxLon < minLon
            ) {
              continue;
            }
            expect(convexOverlapSat(candidatePlane, toPlane(polygon.outer, origin))).toBe(false);
          }
        }
      }
      expect(generated.length).toBeGreaterThan(0);
    });
  }
});
