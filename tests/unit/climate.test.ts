import { describe, expect, it } from "vitest";
import {
  aridity,
  seaLevelTempC,
  snowLineM,
  temperatureC,
  treeLineM
} from "../../src/world/climate/Climate";

describe("DEM climate model", () => {
  it("follows the expected equator-to-pole temperature curve", () => {
    expect(seaLevelTempC(0)).toBeCloseTo(27, 6);
    expect(seaLevelTempC(90)).toBeCloseTo(-25, 6);
    expect(seaLevelTempC(-45)).toBe(seaLevelTempC(45));
    expect(temperatureC(0, 1000)).toBeCloseTo(20.5, 6);
  });

  it("places observed reference snowlines in the right climatic bands", () => {
    expect(snowLineM(0)).toBeGreaterThan(4800);
    expect(snowLineM(0)).toBeLessThan(5000);
    expect(snowLineM(46)).toBeGreaterThan(2600);
    expect(snowLineM(46)).toBeLessThan(3000);
  });

  it("drops the treeline to sea level in Icelandic latitudes", () => {
    expect(treeLineM(64.9)).toBe(0);
    expect(treeLineM(0)).toBeGreaterThan(2500);
  });

  it("makes Hadley-cell subtropics drier than equatorial and storm-track bands", () => {
    const subtropical = aridity(25, 20);
    expect(subtropical).toBeGreaterThan(aridity(0, 20));
    expect(subtropical).toBeGreaterThan(aridity(55, 20));
    expect(aridity(25, 20)).toBe(aridity(25, 20));
  });
});
