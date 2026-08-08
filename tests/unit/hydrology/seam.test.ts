import { describe, expect, it } from "vitest";
import { reconcileSeam, type HydrologyRegionData } from "../../../src/world/hydrology/HydrologyRegion";

function region(x: number): HydrologyRegionData {
  const width = 16;
  const cells = width * width;
  const downstream = new Int32Array(cells).fill(-1);
  for (let y = 0; y < width; y += 1) {
    for (let px = 0; px < width - 1; px += 1) downstream[y * width + px] = y * width + px + 1;
  }
  const accumulation = new Uint32Array(cells);
  const water = new Uint8Array(cells * 2);
  for (let y = 0; y < width; y += 1) {
    for (let px = 0; px < width; px += 1) accumulation[y * width + px] = (x * width + px + 1) * (y + 1);
  }
  return {
    id: { zoom: 10, x, y: 0 }, width, height: width,
    elevations: new Int16Array(cells), filled: new Int16Array(cells), downstream, accumulation, water
  };
}

describe("hydrology region seams", () => {
  it("agrees on the shared flow and preserves monotone downstream width", () => {
    const west = region(0);
    const east = region(1);
    // Simulate the independent solve underestimating the neighbour's inflow.
    for (let y = 0; y < east.height; y += 1) east.accumulation[y * east.width] = y + 1;
    reconcileSeam(west, east, "east-west");
    for (let y = 0; y < west.height; y += 1) {
      const wi = y * west.width + west.width - 1;
      const ei = y * east.width;
      expect(east.accumulation[ei]).toBe(west.accumulation[wi]);
      for (let x = 1; x < east.width; x += 1) {
        expect(east.accumulation[y * east.width + x]).toBeGreaterThanOrEqual(east.accumulation[y * east.width + x - 1]);
      }
    }
  });
});
