import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { WakeVortexField } from "../../src/aircraft/WakeVortexField";
import { contrailThermodynamicFactor } from "../../src/effects/ContrailSystem";
import { getAtmosphericState } from "../../src/world/AtmosphereModel";
import { standardAeroEnvironment } from "../../src/aircraft/AeroEnvironmentSample";

describe("aircraft planetary environment", () => {
  it("forms contrails in cold moist air and not warm dry air", () => {
    const cold = standardAeroEnvironment(getAtmosphericState(10_000), new THREE.Vector3());
    cold.temperatureKelvin = 220;
    cold.relativeHumidity = 0.9;
    const warm = { ...cold, temperatureKelvin: 280, relativeHumidity: 0.2 };
    expect(contrailThermodynamicFactor(cold)).toBeGreaterThan(0.8);
    expect(contrailThermodynamicFactor(warm)).toBe(0);
  });

  it("generates, advects, sinks and decays a bounded aerodynamic wake", () => {
    const field = new WakeVortexField(4, 0.1);
    const position = new THREE.Vector3();
    const wind = new THREE.Vector3(10, 0, 0);
    field.emit(
      {
        id: "heavy",
        position,
        spanMeters: 60,
        massKilograms: 250_000,
        airspeedMetersPerSecond: 80,
        densityKilogramsPerCubicMeter: 1.1,
        loadFactor: 1,
        wind,
        turbulence: 0.05
      },
      new THREE.Quaternion(),
      0.2
    );
    expect(field.activeCount).toBe(1);
    expect(field.sampleEncounter(new THREE.Vector3(-25, 0, 0), 14).strength).toBeGreaterThan(0);
    expect(field.sampleEncounter(new THREE.Vector3(-25, 0, 0), 14, "heavy").strength).toBe(0);
    for (let index = 0; index < 2_000; index += 1) field.update(0.1, wind, 1);
    expect(field.activeCount).toBe(0);
  });

  it("keeps independent traffic emission cadences and obeys the graphics-independent field cap", () => {
    const field = new WakeVortexField(8, 0.1);
    for (const id of ["traffic:a", "traffic:b"])
      field.emit(
        {
          id,
          position: new THREE.Vector3(),
          spanMeters: 35,
          massKilograms: 70_000,
          airspeedMetersPerSecond: 90,
          densityKilogramsPerCubicMeter: 1.1,
          loadFactor: 1,
          wind: new THREE.Vector3(),
          turbulence: 0.05
        },
        new THREE.Quaternion(),
        0.1
      );
    expect(field.activeCount).toBe(2);
    field.update(0.02, new THREE.Vector3(), 0.05, 0, 1);
    expect(field.activeCount).toBe(1);
  });
});
