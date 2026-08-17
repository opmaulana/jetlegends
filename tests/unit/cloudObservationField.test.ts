import { describe, expect, it } from "vitest";
import {
  CloudObservationField,
  type CloudObservationGrid
} from "../../src/world/weather/CloudObservationField";

function grid(): CloudObservationGrid {
  const observedAt = "2026-08-14T14:20:21.5Z";
  return {
    schemaVersion: 1,
    provider: "NOAA GOES-19 ABI",
    source: "s3://noaa-goes19",
    observedAt,
    generatedAt: "2026-08-14T14:35:00Z",
    coverage: [-75, 40, -74, 41],
    gridStepDegrees: 1,
    cells: [
      [40, -75, 0],
      [40, -74, 1],
      [41, -75, 0.5],
      [41, -74, 0.75]
    ].map(([latitude, longitude, coverage]) => ({
      latitude,
      longitude,
      observedAt,
      lowCoverage: coverage,
      midCoverage: coverage * 0.5,
      highCoverage: 0,
      opticalThickness: coverage * 20,
      cloudTopHeightMetersMSL: 2_000 + coverage * 8_000,
      confidence: 0.9,
      source: "noaa-goes19-abi-l2"
    }))
  };
}

describe("physical cloud observation grid", () => {
  it("bilinearly samples physical fields without creating per-frame cells", () => {
    const field = new CloudObservationField();
    field.installGrid(grid());
    const sample = field.sampleAt(40.5, -74.5)!;
    expect(sample.lowCoverage).toBeCloseTo(0.5625);
    expect(sample.opticalThickness).toBeCloseTo(11.25);
    expect(sample.cloudTopHeightMetersMSL).toBeCloseTo(6_500);
    expect(field.gridCellCount).toBe(4);
  });

  it("builds one bounded macro patch and reuses it", () => {
    const field = new CloudObservationField();
    field.installGrid(grid());
    const first = field.macroPatchAt(40.5, -74.5, 100_000, 16)!;
    const second = field.macroPatchAt(40.501, -74.501, 100_100, 16)!;
    expect(second).toBe(first);
    expect(first.coverage).toHaveLength(16 * 16 * 4);
    // Alpha must stay opaque: the deck shader reads .rgb, but an RGBA texture
    // with a zero alpha would still be wrong for anything sampling it later.
    expect(first.coverage[3]).toBe(255);
  });
});
