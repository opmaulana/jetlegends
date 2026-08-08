import { describe, expect, it } from "vitest";
import { solveHydrology } from "../../../src/world/hydrology/HydrologyGrid";

describe("hydrology determinism", () => {
  it("returns byte-identical fields for the same DEM", () => {
    const width = 64;
    const dem = new Int16Array(width * width);
    for (let y = 0; y < width; y += 1) {
      for (let x = 0; x < width; x += 1) dem[y * width + x] = 900 - y * 3 + ((x * 17 + y * 31) % 13);
    }
    const a = solveHydrology(dem, width, width);
    const b = solveHydrology(dem, width, width);
    expect(a.filled).toEqual(b.filled);
    expect(a.directions).toEqual(b.directions);
    expect(a.accumulation).toEqual(b.accumulation);
    expect(a.water).toEqual(b.water);
  });
});
