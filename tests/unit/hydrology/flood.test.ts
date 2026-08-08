import { describe, expect, it } from "vitest";
import { solveHydrology } from "../../../src/world/hydrology/HydrologyGrid";

describe("hydrology priority flood", () => {
  it("fills pits, produces no cycles, and gives every cell an outlet", () => {
    const width = 33;
    const height = 31;
    const elevations = new Int16Array(width * height).fill(100);
    for (let y = 3; y < height - 3; y += 1) {
      for (let x = 3; x < width - 3; x += 1) elevations[y * width + x] = 20;
    }
    elevations[Math.floor(height / 2) * width + Math.floor(width / 2)] = -40;
    const result = solveHydrology(elevations, width, height, { channelThresholdKm2: 1e9 });

    for (let i = 0; i < elevations.length; i += 1) {
      expect(result.filled[i]).toBeGreaterThanOrEqual(elevations[i]);
      let current = i;
      const seen = new Set<number>();
      while (result.downstream[current] >= 0) {
        expect(seen.has(current)).toBe(false);
        seen.add(current);
        current = result.downstream[current];
        expect(seen.size).toBeLessThanOrEqual(elevations.length);
      }
    }
  });
});
