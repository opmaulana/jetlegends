import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { getAtmosphericState, getMachNumber } from "../../src/world/AtmosphereModel";
import { RcsController } from "../../src/aircraft/RcsController";

describe("Space Physics & Atmospheric Model", () => {
  it("calculates atmospheric density decay accurately across altitudes", () => {
    const seaLevel = getAtmosphericState(0);
    expect(seaLevel.density).toBeCloseTo(1.225, 2);
    expect(seaLevel.regime).toBe("TROPOSPHERE");
    expect(seaLevel.speedOfSound).toBeCloseTo(340.3, 0);

    const troposphere11k = getAtmosphericState(11000);
    expect(troposphere11k.density).toBeLessThan(0.4);
    expect(troposphere11k.density).toBeGreaterThan(0.3);

    const stratosphere45k = getAtmosphericState(45000);
    expect(stratosphere45k.density).toBeLessThan(0.005);
    expect(stratosphere45k.regime).toBe("STRATOSPHERE");

    const thermosphere150k = getAtmosphericState(150000);
    expect(thermosphere150k.density).toBeLessThan(1e-6);
    expect(thermosphere150k.regime).toBe("ORBITAL SPACE");
  });

  it("calculates Mach numbers correctly", () => {
    const mach1AtSeaLevel = getMachNumber(340.3, 0);
    expect(mach1AtSeaLevel).toBeCloseTo(1.0, 1);

    const mach3InStratosphere = getMachNumber(885, 20000);
    // Speed of sound at 20km (216.65K) ~295 m/s, so 885 m/s is ~Mach 3.0
    expect(mach3InStratosphere).toBeCloseTo(3.0, 1);
  });

  it("activates RCS reaction thrusters in low dynamic pressure vacuum", () => {
    const rcs = new RcsController();
    const angVel = new THREE.Vector3(0, 0, 0);
    const input = {
      pitch: 1.0,
      roll: 0.5,
      yaw: 0.0,
      throttle: 0.5,
      pitchTrim: 0,
      brake: false,
      afterburner: false,
      directLaw: false
    };

    // Low dynamic pressure (near space vacuum) -> RCS fully active
    const blendFactorHigh = rcs.applyRCS(angVel, input, 5, 0.016);
    expect(blendFactorHigh).toBeGreaterThan(0.8);
    expect(angVel.x).toBeGreaterThan(0); // Pitch commanded

    // High dynamic pressure (sea level cruise ~15,000 Pa) -> RCS inactive (aerodynamics active)
    const angVelSea = new THREE.Vector3(0, 0, 0);
    const blendFactorSea = rcs.applyRCS(angVelSea, input, 15000, 0.016);
    expect(blendFactorSea).toBe(0);
    expect(angVelSea.x).toBe(0);
  });
});
