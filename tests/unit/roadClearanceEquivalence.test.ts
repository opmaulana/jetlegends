import { describe, expect, it } from "vitest";

import {
  footprintClearsRoadGraph,
  footprintClearsRoadGraphReference,
  roadClearancePrepareStats
} from "../../src/world/buildings/RoadAwareBuildingFallback";
import type { RoadGraphTile } from "../../src/world/roads/RoadGraph";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const CLASSES = ["primary", "secondary", "tertiary", "residential", "service", "unclassified"];

function makeTile(
  random: () => number,
  options: {
    segments: number;
    baseLatitude: number;
    baseLongitude: number;
    flags?: string[];
    connectors?: number;
  }
): RoadGraphTile {
  const segments = [];
  const connectors = [];
  for (let index = 0; index < options.segments; index += 1) {
    const latitude = options.baseLatitude + random() * 0.01;
    const longitude = options.baseLongitude + random() * 0.01;
    const vertexCount = 2 + Math.floor(random() * 3);
    const geometry = [];
    let currentLatitude = latitude;
    let currentLongitude = longitude;
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      geometry.push({ latitude: currentLatitude, longitude: currentLongitude });
      currentLatitude += (random() - 0.5) * 0.002;
      currentLongitude += (random() - 0.5) * 0.002;
    }
    const connectorId = `c-${index}`;
    segments.push({
      id: `s-${index}`,
      roadClass: CLASSES[Math.floor(random() * CLASSES.length)],
      connectorRefs: [{ connectorId }],
      levelRules: [],
      flags: options.flags && random() < 0.2 ? options.flags : [],
      geometry
    });
    if (index < (options.connectors ?? options.segments)) {
      connectors.push({ id: connectorId, latitude, longitude });
    }
  }
  return { segments, connectors } as unknown as RoadGraphTile;
}

function candidate(
  latitude: number,
  longitude: number,
  widthDegrees: number,
  depthDegrees: number
) {
  return [
    { latitude, longitude },
    { latitude, longitude: longitude + widthDegrees },
    { latitude: latitude + depthDegrees, longitude: longitude + widthDegrees },
    { latitude: latitude + depthDegrees, longitude },
    { latitude, longitude }
  ];
}

describe("road clearance prepared path equivalence", () => {
  it("matches the reference across a large deterministic sweep", () => {
    const random = seeded(4242);
    let compared = 0;
    let cleared = 0;
    let blocked = 0;
    for (let tileIndex = 0; tileIndex < 24; tileIndex += 1) {
      const tile = makeTile(random, {
        segments: 12 + Math.floor(random() * 20),
        baseLatitude: 51.46 + random() * 0.02,
        baseLongitude: -0.46 + random() * 0.02,
        flags: ["bridge", "tunnel", "indoor"]
      });
      for (let probe = 0; probe < 90; probe += 1) {
        const footprint = candidate(
          51.455 + random() * 0.03,
          -0.465 + random() * 0.03,
          0.00005 + random() * 0.0004,
          0.00005 + random() * 0.0004
        );
        const reference = footprintClearsRoadGraphReference(footprint, tile);
        const prepared = footprintClearsRoadGraph(footprint, tile);
        compared += 1;
        if (reference) cleared += 1;
        else blocked += 1;
        expect(prepared).toBe(reference);
      }
    }
    expect(compared).toBe(24 * 90);
    // Both outcomes must actually occur or the sweep proves nothing.
    expect(cleared).toBeGreaterThan(0);
    expect(blocked).toBeGreaterThan(0);
  });

  it("matches the reference for candidates hugging a corridor boundary", () => {
    const random = seeded(99);
    const tile = makeTile(random, {
      segments: 20,
      baseLatitude: 51.47,
      baseLongitude: -0.45
    });
    for (const segment of tile.segments) {
      const start = segment.geometry[0];
      // Sweep outward across the exclusion corridor edge in fine steps.
      for (let step = 0; step < 40; step += 1) {
        const offset = step * 0.000015;
        const footprint = candidate(
          start.latitude + offset,
          start.longitude + offset,
          0.00012,
          0.00012
        );
        expect(footprintClearsRoadGraph(footprint, tile)).toBe(
          footprintClearsRoadGraphReference(footprint, tile)
        );
      }
    }
  });

  it("matches the reference at the equator, London and high latitude", () => {
    for (const baseLatitude of [0.0, 51.47, 71.5, -62.3]) {
      const random = seeded(7 + Math.round(Math.abs(baseLatitude) * 10));
      const tile = makeTile(random, {
        segments: 18,
        baseLatitude,
        baseLongitude: 12.5
      });
      for (let probe = 0; probe < 120; probe += 1) {
        const footprint = candidate(
          baseLatitude - 0.002 + random() * 0.016,
          12.495 + random() * 0.016,
          0.00008 + random() * 0.0003,
          0.00008 + random() * 0.0003
        );
        expect(footprintClearsRoadGraph(footprint, tile)).toBe(
          footprintClearsRoadGraphReference(footprint, tile)
        );
      }
    }
  });

  it("matches the reference when bridge, tunnel and indoor segments are present", () => {
    const random = seeded(555);
    const tile = makeTile(random, {
      segments: 30,
      baseLatitude: 51.47,
      baseLongitude: -0.45,
      flags: ["bridge", "tunnel", "indoor"]
    });
    for (let probe = 0; probe < 200; probe += 1) {
      const footprint = candidate(
        51.465 + random() * 0.02,
        -0.455 + random() * 0.02,
        0.0001 + random() * 0.0003,
        0.0001 + random() * 0.0003
      );
      expect(footprintClearsRoadGraph(footprint, tile)).toBe(
        footprintClearsRoadGraphReference(footprint, tile)
      );
    }
  });

  it("rejects degenerate footprints exactly as the reference does", () => {
    const tile = makeTile(seeded(3), {
      segments: 6,
      baseLatitude: 51.47,
      baseLongitude: -0.45
    });
    const degenerate = [
      { latitude: 51.47, longitude: -0.45 },
      { latitude: 51.4701, longitude: -0.45 }
    ];
    expect(footprintClearsRoadGraph(degenerate, tile)).toBe(
      footprintClearsRoadGraphReference(degenerate, tile)
    );
  });

  it("reuses prepared tile data instead of rebuilding per candidate", () => {
    const tile = makeTile(seeded(17), {
      segments: 15,
      baseLatitude: 51.47,
      baseLongitude: -0.45
    });
    const before = { ...roadClearancePrepareStats };
    for (let probe = 0; probe < 50; probe += 1) {
      footprintClearsRoadGraph(
        candidate(51.47 + probe * 0.0001, -0.45, 0.00012, 0.00012),
        tile
      );
    }
    const misses = roadClearancePrepareStats.misses - before.misses;
    const hits = roadClearancePrepareStats.hits - before.hits;
    expect(misses).toBeLessThanOrEqual(1);
    expect(hits).toBeGreaterThanOrEqual(49);
  });
});
