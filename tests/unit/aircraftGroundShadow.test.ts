import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  AircraftGroundShadow,
  aircraftShadowOpacity
} from "../../src/effects/AircraftGroundShadow";

describe("AircraftGroundShadow", () => {
  it("is strongest on sunlit tarmac and fades away after departure", () => {
    expect(aircraftShadowOpacity(0, 1, 0)).toBeCloseTo(0.5);
    expect(aircraftShadowOpacity(0, 1, 1)).toBeLessThan(0.25);
    expect(aircraftShadowOpacity(300, 1, 0)).toBe(0);
    expect(aircraftShadowOpacity(0, 0, 0)).toBe(0);
  });

  it("places a bounded transparent receiver beneath the aircraft", () => {
    const shadow = new AircraftGroundShadow();
    const active = shadow.update(
      new THREE.Vector3(12, 4, -30),
      1.5,
      2.5,
      20,
      1,
      0,
      true,
      1 / 60
    );

    expect(active).toBe(true);
    expect(shadow.mesh.visible).toBe(true);
    // Seeded to the queried ground height on the first visible frame, plus the
    // fixed depth bias that keeps it off the composited tarmac.
    expect(shadow.mesh.position.toArray()).toEqual([12, 1.56, -30]);
    expect(shadow.mesh.scale.x).toBe(80);
    expect(shadow.mesh.receiveShadow).toBe(true);
    expect(shadow.mesh.material.depthWrite).toBe(false);
    shadow.dispose();
  });
});
