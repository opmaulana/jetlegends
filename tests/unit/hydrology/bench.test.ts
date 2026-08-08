import { describe, expect, it } from "vitest";
import { solveHydrology } from "../../../src/world/hydrology/HydrologyGrid";

describe("hydrology priority-flood benchmark", () => {
  it("measures a production-sized 1152-square integer DEM", () => {
    const size = 1152;
    const dem = new Int16Array(size * size);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        dem[y * size + x] = 2400 - Math.floor(y * 1.4) + Math.round(18 * Math.sin(x * 0.021));
      }
    }
    const start = performance.now();
    const result = solveHydrology(dem, size, size, { channelThresholdKm2: 1e12 });
    const elapsed = performance.now() - start;
    console.info(`HYDROLOGY 1152²: ${elapsed.toFixed(1)} ms`);
    expect(result.accumulation.length).toBe(size * size);
    // A regression guard, deliberately looser than the 250-350 ms target for CI.
    expect(elapsed).toBeLessThan(5_000);
  }, 10_000);
});
