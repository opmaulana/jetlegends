import { describe, it, expect } from "vitest";
import { altitudeAboveContact, computeAltitudeState } from "../../src/world/AltitudeAPI";
import { TELEPORT_PRESETS } from "../../src/game/TeleportPresets";
import { LandMaskProvider } from "../../src/world/LandMaskProvider";
import { LandCoverProvider } from "../../src/world/LandCoverProvider";

describe("Canonical Altitude API & Geographic Systems", () => {
  it("computes MSL, AGL, and terrain elevation consistently", () => {
    const state = computeAltitudeState(3500, 500);
    expect(state.altitudeMSL).toBe(3500);
    expect(state.terrainElevationMSL).toBe(500);
    expect(state.altitudeAGL).toBe(3000);
    expect(state.radarAltitude).toBe(3000);
  });

  it("clamps negative AGL to zero when below terrain", () => {
    const state = computeAltitudeState(200, 500);
    expect(state.altitudeMSL).toBe(200);
    expect(state.altitudeAGL).toBe(0);
  });

  it("calibrates a deployed landing gear contact to zero AGL", () => {
    expect(altitudeAboveContact(1.834, 1.834)).toBe(0);
    expect(altitudeAboveContact(101.834, 1.834)).toBeCloseTo(100);
    expect(altitudeAboveContact(0.5, 1.834)).toBe(0);
  });

  it("verifies teleport presets contain valid geodetic coordinates", () => {
    expect(TELEPORT_PRESETS.length).toBeGreaterThanOrEqual(7);

    for (const preset of TELEPORT_PRESETS) {
      expect(preset.coord.latitude).toBeGreaterThanOrEqual(-90);
      expect(preset.coord.latitude).toBeLessThanOrEqual(90);
      expect(preset.coord.longitude).toBeGreaterThanOrEqual(-180);
      expect(preset.coord.longitude).toBeLessThanOrEqual(180);
      expect(preset.coord.altitude).toBeGreaterThan(0);
    }
  });

  it("verifies land mask provider surface classifications", () => {
    const mask = new LandMaskProvider();
    // Mid Pacific should be deep ocean
    const pacific = mask.getSurfaceType(0, -140);
    expect(pacific).toBe("ocean_deep");
  });

  it("verifies land cover provider classifications", () => {
    const cover = new LandCoverProvider();
    expect(cover.getLandCover(75, 0, 3200)).toBe("snow");
    expect(cover.getLandCover(20, 10, 500)).toBe("desert");
  });
});
