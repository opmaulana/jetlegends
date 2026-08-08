import { describe, expect, it } from "vitest";
import { HydrologyGridSolver } from "../../../src/world/hydrology/HydrologyGrid";

describe("hydrology sliced budget", () => {
  it("never consumes more primary cell operations than requested", () => {
    const size = 96;
    const dem = new Int16Array(size * size);
    for (let i = 0; i < dem.length; i += 1) dem[i] = 1000 - Math.floor(i / size);
    const solver = new HydrologyGridSolver(dem, size, size, { channelThresholdKm2: 1e9 });
    let calls = 0;
    let done = false;
    while (!done) {
      const progress = solver.step(37);
      expect(progress.operations).toBeLessThanOrEqual(37);
      calls += 1;
      done = progress.done;
      if (done) break;
      expect(calls).toBeLessThan(10_000);
    }
    expect(calls).toBeGreaterThan(10);
  });
});
