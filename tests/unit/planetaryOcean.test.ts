import { describe, expect, it } from "vitest";
import { buildCurvedAnnulus } from "../../src/world/OceanSystem";
import { BathymetryField } from "../../src/world/ocean/BathymetryField";
import { OceanWaveState } from "../../src/world/ocean/OceanWaveState";
import { OceanMaskField } from "../../src/world/ocean/OceanMaskField";
import {
  cesiumWaterMaskKey,
  sampleCesiumWaterMask
} from "../../src/world/ocean/CesiumBathymetryProvider";

describe("planetary ocean", () => {
  it("fails closed over unknown geography and prefers the most confident real mask", () => {
    const mask = new OceanMaskField();
    expect(mask.sampleAt(40.7, -74).coverage).toBe(0);
    mask.addSampler(() => ({ coverage: 1, confidence: 0.9, source: "overture-water" }));
    mask.addSampler(() => ({ coverage: 0, confidence: 0.4, source: "land-mask" }));
    expect(mask.sampleAt(0, -30)).toMatchObject({
      coverage: 1,
      confidence: 0.9,
      source: "overture-water"
    });
  });

  it("invalidates a settled mask when asynchronous terrain evidence arrives", () => {
    const mask = new OceanMaskField();
    const revision = mask.revision;
    mask.invalidate();
    expect(mask.revision).toBe(revision + 1);
  });

  it("addresses and samples Cesium geographic water masks deterministically", () => {
    expect(cesiumWaterMaskKey(0, 0)).toBe("8/256/128");
    expect(
      sampleCesiumWaterMask(
        {
          west: 0,
          south: 0,
          east: Math.PI / 2,
          north: Math.PI / 2,
          pixels: new Uint8Array([0, 64, 128, 255])
        },
        67.5,
        67.5
      )
    ).toBe(1);
  });
  it("builds a circular Earth-curved surface instead of a finite square", () => {
    const geometry = buildCurvedAnnulus(1_000, 10_000, 4, 16);
    const positions = geometry.getAttribute("position");
    const radii = geometry.getAttribute("aRadius");
    let outerY = 0;
    for (let index = 0; index < positions.count; index += 1) {
      if (Math.abs(radii.getX(index) - 10_000) < 0.1) outerY = positions.getY(index);
    }
    expect(outerY).toBeLessThan(-7);
    expect(geometry.index?.count).toBe(4 * 16 * 6);
    geometry.dispose();
  });

  it("prioritizes semantic bathymetry over cached global bathymetry", () => {
    const field = new BathymetryField();
    field.setSampler("cesium-world-bathymetry", () => ({
      depthMeters: 3_000,
      slope: 0.1,
      shelfFactor: 0,
      confidence: 0.8,
      source: "cesium-world-bathymetry"
    }));
    field.setSampler("semantic", () => ({
      depthMeters: 42,
      slope: 0.02,
      shelfFactor: 0.9,
      confidence: 0.9,
      source: "semantic"
    }));
    expect(field.sampleAt(0, 0).depthMeters).toBe(42);
  });

  it("produces deterministic bounded spectra from observed macro waves", () => {
    const observation = {
      significantWaveHeightMeters: 2.2,
      meanPeriodSeconds: 9,
      meanDirectionRadians: 1.3,
      windSpeedMetersPerSecond: 14
    };
    const first = new OceanWaveState(observation, 42);
    const second = new OceanWaveState(observation, 42);
    expect(first.components).toEqual(second.components);
    expect(first.components).toHaveLength(5);
    expect(first.heightAt(100, 200, 30)).toBe(second.heightAt(100, 200, 30));
  });
});
