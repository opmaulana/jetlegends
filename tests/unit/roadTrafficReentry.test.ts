import { describe, expect, it } from "vitest";
import {
  buildLightFieldCell,
  referenceVehiclePosition
} from "../../src/world/lights/LightFieldBuilder";
import { mercatorTileFor } from "../../src/cesium/lights/CityLightResidency";

import {
  createRoadTrafficStreams,
  sampleTrafficStream
} from "../../src/world/roads/RoadTrafficSystem";
import type { RoadGraphTile } from "../../src/world/roads/RoadGraph";

/**
 * Bounding traffic to a visual band means a tile's streams are destroyed on
 * exit and rebuilt on re-entry. That is only acceptable if the rebuilt stream
 * resumes at the current simulation phase — otherwise every vehicle visibly
 * restarts at its segment origin as the aircraft turns back.
 */
function tile(segmentCount = 6, seed = 3): RoadGraphTile {
  let state = seed >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const segments = [];
  const connectors = [];
  for (let index = 0; index < segmentCount; index += 1) {
    const latitude = 51.5 + index * 0.002;
    const longitude = -0.12 + index * 0.0015;
    const connectorId = `c-${index}`;
    segments.push({
      id: `seg-${index}`,
      roadClass: index % 2 === 0 ? "primary" : "residential",
      connectorRefs: [{ connectorId }],
      levelRules: [],
      flags: [],
      geometry: [
        { latitude, longitude },
        { latitude: latitude + 0.003 + random() * 0.001, longitude: longitude + 0.002 },
        { latitude: latitude + 0.006, longitude: longitude + 0.004 + random() * 0.001 }
      ]
    });
    connectors.push({ id: connectorId, latitude, longitude });
  }
  return { segments, connectors } as unknown as RoadGraphTile;
}

const ARGS = [12.0, 0.7, 1, 64] as const;

function build(source: RoadGraphTile) {
  return createRoadTrafficStreams(source, ...ARGS);
}

function fingerprint(point: { latitude: number; longitude: number }) {
  return `${point.latitude.toFixed(10)},${point.longitude.toFixed(10)}`;
}

describe("traffic stream re-entry", () => {
  it("rebuilds identical stream identity and phase for unchanged tile data", () => {
    const source = tile();
    const first = build(source);
    const second = build(source);
    expect(second.length).toBe(first.length);
    expect(first.length).toBeGreaterThan(0);
    for (let index = 0; index < first.length; index += 1) {
      expect(second[index].id).toBe(first[index].id);
      expect(second[index].phaseMeters).toBe(first[index].phaseMeters);
      expect(second[index].speedMetersPerSecond).toBe(first[index].speedMetersPerSecond);
      expect(second[index].lengthMeters).toBe(first[index].lengthMeters);
    }
  });

  it("resumes at the current simulation phase rather than restarting", () => {
    const source = tile();
    const original = build(source);
    // Fly away long enough that vehicles have travelled a long way.
    const elapsed = 137.5;
    const beforeExit = original.map((stream) => fingerprint(sampleTrafficStream(stream, elapsed)));

    // Leaving the band destroys the streams; re-entry rebuilds them.
    const rebuilt = build(source);
    const afterReentry = rebuilt.map((stream) => fingerprint(sampleTrafficStream(stream, elapsed)));

    expect(afterReentry).toEqual(beforeExit);
  });

  it("does not place rebuilt vehicles at their segment origin", () => {
    const source = tile();
    const rebuilt = build(source);
    const elapsed = 137.5;
    let moved = 0;
    for (const stream of rebuilt) {
      const atStart = fingerprint(sampleTrafficStream(stream, 0));
      const atElapsed = fingerprint(sampleTrafficStream(stream, elapsed));
      if (atStart !== atElapsed) moved += 1;
    }
    // A restart bug would place every vehicle back at its t=0 position.
    expect(moved).toBeGreaterThan(0);
  });

  it("puts a rebuilt light-field cell's vehicles exactly where the old one had them", () => {
    // Vehicle position is a pure function of the global light clock and the
    // immutable cell data, so dropping and rebuilding a cell cannot restart it.
    const source = tile();
    const first = source.segments[0].geometry[0];
    const cell = mercatorTileFor(first.latitude, first.longitude, 13);
    const make = () =>
      buildLightFieldCell({
        cell,
        features: [source],
        ground: { sample: () => 5 },
        settlementIntensity: 1,
        regionalEmission: 1,
        traffic: true
      });
    const original = make();
    expect(original.vehicleLightCount).toBeGreaterThan(0);
    const clock = 80.5;
    const before = Array.from({ length: original.vehicleLightCount }, (_, light) =>
      referenceVehiclePosition(original, original.pathTexels, light, clock)
    );
    const rebuilt = make();
    const after = Array.from({ length: rebuilt.vehicleLightCount }, (_, light) =>
      referenceVehiclePosition(rebuilt, rebuilt.pathTexels, light, clock)
    );
    expect(after).toEqual(before);
  });

  it("is unaffected by how many times a tile has entered and left", () => {
    const source = tile();
    const elapsed = 61.25;
    const reference = build(source).map((stream) =>
      fingerprint(sampleTrafficStream(stream, elapsed))
    );
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const cycled = build(source).map((stream) =>
        fingerprint(sampleTrafficStream(stream, elapsed))
      );
      expect(cycled).toEqual(reference);
    }
  });

  it("wraps continuously instead of jumping at loop boundaries", () => {
    const [stream] = build(tile());
    expect(stream).toBeDefined();
    const period = stream.lengthMeters / stream.speedMetersPerSecond;
    // One full period later the vehicle must be back where it started.
    const start = fingerprint(sampleTrafficStream(stream, 0));
    const wrapped = fingerprint(sampleTrafficStream(stream, period));
    expect(wrapped).toBe(start);
  });
});
