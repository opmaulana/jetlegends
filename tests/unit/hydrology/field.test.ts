import { describe, expect, it } from "vitest";
import { HydrologyField, hydrologyLayerFor } from "../../../src/world/hydrology/HydrologyField";
import { HYDROLOGY_CORE_SIZE, type HydrologyRegionData } from "../../../src/world/hydrology/HydrologyRegion";

describe("regional hydrology field", () => {
  it("uses stable layers and serves synchronous gameplay samples", () => {
    const cells = HYDROLOGY_CORE_SIZE * HYDROLOGY_CORE_SIZE;
    const data: HydrologyRegionData = {
      id: { zoom: 10, x: 512, y: 512 }, width: HYDROLOGY_CORE_SIZE, height: HYDROLOGY_CORE_SIZE,
      elevations: new Int16Array(cells), filled: new Int16Array(cells), downstream: new Int32Array(cells),
      accumulation: new Uint32Array(cells), water: new Uint8Array(cells * 2)
    };
    // (0,0) lies in z10 region 512/512 and its z12 local pixel is 0/0.
    data.water[0] = 64;
    data.water[1] = 8;
    const field = new HydrologyField();
    expect(field.install(data)).toBe(hydrologyLayerFor(data.id));
    const sample = field.sampleAt(0, 0)!;
    expect(sample.wet).toBe(true);
    expect(sample.depthM).toBe(2);
    expect(sample.catchmentKm2).toBeGreaterThan(0);
    field.dispose();
  });
});
