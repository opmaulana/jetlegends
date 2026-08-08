import { describe, expect, it } from "vitest";
import { proceduralWorldOpacityForAltitude } from "../../src/cesium/CesiumWorldBlend";

describe("proceduralWorldOpacityForAltitude", () => {
  it("keeps procedural ecology fully visible below the transition", () => {
    expect(proceduralWorldOpacityForAltitude(0, 12_000, 26_000)).toBe(1);
    expect(proceduralWorldOpacityForAltitude(11_999, 12_000, 26_000)).toBe(1);
  });

  it("hands off smoothly and monotonically to Cesium imagery", () => {
    const samples = [12_000, 14_000, 17_000, 20_000, 23_000, 26_000]
      .map((altitude) => proceduralWorldOpacityForAltitude(altitude, 12_000, 26_000));
    expect(samples[0]).toBe(1);
    expect(samples.at(-1)).toBe(0);
    for (let index = 1; index < samples.length; index += 1) {
      expect(samples[index]).toBeLessThan(samples[index - 1]);
    }
  });

  it("sanitises invalid altitude and transition ranges", () => {
    expect(proceduralWorldOpacityForAltitude(-500, 1_000, 2_000)).toBe(1);
    expect(proceduralWorldOpacityForAltitude(5_000, 4_000, 3_000)).toBe(0);
  });
});
