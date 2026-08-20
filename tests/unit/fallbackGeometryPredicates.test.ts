import { describe, expect, it } from "vitest";

import {
  polygonsOverlap,
  segmentsIntersect
} from "../../src/world/buildings/RoadAwareBuildingFallback";

const p = (x: number, y: number) => ({ x, y });

describe("segmentsIntersect", () => {
  it("reports a proper crossing", () => {
    expect(segmentsIntersect(p(0, 0), p(10, 10), p(0, 10), p(10, 0))).toBe(true);
  });

  it("rejects parallel separated segments", () => {
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(0, 5), p(10, 5))).toBe(false);
  });

  it("rejects collinear separated segments", () => {
    // The defect this replaces: all four orientations are zero, and the old
    // product test reported these touching.
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(20, 0), p(30, 0))).toBe(false);
    expect(segmentsIntersect(p(0, 0), p(0, 10), p(0, 20), p(0, 30))).toBe(false);
  });

  it("accepts collinear overlapping segments", () => {
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(5, 0), p(15, 0))).toBe(true);
  });

  it("accepts collinear containment", () => {
    expect(segmentsIntersect(p(0, 0), p(20, 0), p(5, 0), p(10, 0))).toBe(true);
  });

  it("accepts endpoint contact", () => {
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(10, 0), p(20, 5))).toBe(true);
  });

  it("accepts a T junction", () => {
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(5, 0), p(5, 9))).toBe(true);
  });

  it("treats a degenerate zero-length segment as a point containment test", () => {
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(5, 0), p(5, 0))).toBe(true);
    expect(segmentsIntersect(p(0, 0), p(10, 0), p(50, 0), p(50, 0))).toBe(false);
  });
});

const ring = (
  minLongitude: number,
  minLatitude: number,
  size: number,
  clockwise = false
) => {
  const points = [
    { longitude: minLongitude, latitude: minLatitude },
    { longitude: minLongitude + size, latitude: minLatitude },
    { longitude: minLongitude + size, latitude: minLatitude + size },
    { longitude: minLongitude, latitude: minLatitude + size },
    { longitude: minLongitude, latitude: minLatitude }
  ];
  return clockwise ? [...points].reverse() : points;
};

describe("polygonsOverlap", () => {
  it("rejects separated rectangles", () => {
    expect(polygonsOverlap(ring(0, 0, 0.001), ring(0.01, 0.01, 0.001))).toBe(false);
  });

  it("accepts partially overlapping rectangles", () => {
    expect(polygonsOverlap(ring(0, 0, 0.002), ring(0.001, 0.001, 0.002))).toBe(true);
  });

  it("accepts full containment in both directions", () => {
    const outer = ring(0, 0, 0.01);
    const inner = ring(0.004, 0.004, 0.002);
    expect(polygonsOverlap(outer, inner)).toBe(true);
    expect(polygonsOverlap(inner, outer)).toBe(true);
  });

  it("is false for polygons that are collinear on infinite lines but bbox-disjoint", () => {
    // Same latitude band, far apart in longitude. The old collinear defect
    // made these report as overlapping.
    expect(polygonsOverlap(ring(0, 0, 0.001), ring(0.05, 0, 0.001))).toBe(false);
  });

  it("classifies containment correctly regardless of edge direction", () => {
    // Exercises the descending-edge branch of the crossing test.
    const outer = ring(0, 0, 0.01);
    const outerReversed = [...outer].reverse();
    const inner = ring(0.004, 0.004, 0.002);
    expect(polygonsOverlap(outerReversed, inner)).toBe(true);
    expect(polygonsOverlap(inner, outerReversed)).toBe(true);
  });

  it("is symmetric", () => {
    const cases: [ReturnType<typeof ring>, ReturnType<typeof ring>][] = [
      [ring(0, 0, 0.002), ring(0.001, 0.001, 0.002)],
      [ring(0, 0, 0.001), ring(0.01, 0.01, 0.001)],
      [ring(0, 0, 0.01), ring(0.004, 0.004, 0.002)],
      [ring(0, 0, 0.001), ring(0.001, 0, 0.001)]
    ];
    for (const [a, b] of cases) {
      expect(polygonsOverlap(a, b)).toBe(polygonsOverlap(b, a));
    }
  });

  it("does not depend on winding order", () => {
    const a = ring(0, 0, 0.002);
    const b = ring(0.001, 0.001, 0.002);
    const expected = polygonsOverlap(a, b);
    expect(polygonsOverlap(ring(0, 0, 0.002, true), b)).toBe(expected);
    expect(polygonsOverlap(a, ring(0.001, 0.001, 0.002, true))).toBe(expected);
    expect(polygonsOverlap(ring(0, 0, 0.002, true), ring(0.001, 0.001, 0.002, true))).toBe(
      expected
    );
  });

  it("treats edge contact as overlap", () => {
    expect(polygonsOverlap(ring(0, 0, 0.001), ring(0.001, 0, 0.001))).toBe(true);
  });

  it("treats corner contact as overlap", () => {
    expect(polygonsOverlap(ring(0, 0, 0.001), ring(0.001, 0.001, 0.001))).toBe(true);
  });

  it("rejects rings with too few vertices", () => {
    const degenerate = [
      { longitude: 0, latitude: 0 },
      { longitude: 0.001, latitude: 0 }
    ];
    expect(polygonsOverlap(degenerate, ring(0, 0, 0.001))).toBe(false);
  });
});

describe("bbox-disjoint invariant", () => {
  function boundsOf(points: readonly { longitude: number; latitude: number }[]) {
    let minLongitude = Infinity;
    let maxLongitude = -Infinity;
    let minLatitude = Infinity;
    let maxLatitude = -Infinity;
    for (const point of points) {
      minLongitude = Math.min(minLongitude, point.longitude);
      maxLongitude = Math.max(maxLongitude, point.longitude);
      minLatitude = Math.min(minLatitude, point.latitude);
      maxLatitude = Math.max(maxLatitude, point.latitude);
    }
    return { minLongitude, maxLongitude, minLatitude, maxLatitude };
  }

  it("never reports overlap for bbox-disjoint polygon pairs", () => {
    let state = 12345 >>> 0;
    const random = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let checked = 0;
    for (let trial = 0; trial < 4_000; trial += 1) {
      const a = ring(random() * 0.02, random() * 0.02, 0.0005 + random() * 0.002);
      const b = ring(random() * 0.02, random() * 0.02, 0.0005 + random() * 0.002);
      const ba = boundsOf(a);
      const bb = boundsOf(b);
      const disjoint =
        ba.maxLongitude < bb.minLongitude ||
        bb.maxLongitude < ba.minLongitude ||
        ba.maxLatitude < bb.minLatitude ||
        bb.maxLatitude < ba.minLatitude;
      if (!disjoint) continue;
      checked += 1;
      expect(polygonsOverlap(a, b)).toBe(false);
    }
    expect(checked).toBeGreaterThan(100);
  });
});
