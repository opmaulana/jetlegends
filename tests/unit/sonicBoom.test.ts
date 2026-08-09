import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  SonicBoomEffect,
  shockwaveOpacity,
  vapourConeRadius,
  vapourConeStrength
} from "../../src/effects/SonicBoomEffect";

describe("sonic boom effect", () => {
  it("appears as a short pressure front and fully dissipates", () => {
    expect(shockwaveOpacity(0)).toBe(0);
    expect(shockwaveOpacity(0.1)).toBeGreaterThan(0.5);
    expect(shockwaveOpacity(2)).toBe(0);
  });

  it("uses a fixed reusable pulse pool", () => {
    const effect = new SonicBoomEffect();
    const pulses = () =>
      effect.group.children.filter((child) => child.type === "Group" && child.visible);
    effect.trigger(new THREE.Vector3(), new THREE.Quaternion(), 13.6, 1);
    expect(pulses()).toHaveLength(1);
    effect.update(2);
    expect(pulses()).toHaveLength(0);
    effect.dispose();
  });
});

describe("Prandtl-Glauert vapour cone", () => {
  it("peaks at the barrier and is gone either side of it", () => {
    const humid = 1;
    expect(vapourConeStrength(0.7, humid)).toBe(0);
    expect(vapourConeStrength(0.98, humid)).toBeGreaterThan(0.9);
    expect(vapourConeStrength(1.4, humid)).toBe(0);
    // Symmetric-ish shoulders: building below the barrier, clearing above it.
    expect(vapourConeStrength(0.93, humid)).toBeGreaterThan(0);
    expect(vapourConeStrength(1.1, humid)).toBeGreaterThan(0);
    expect(vapourConeStrength(1.1, humid)).toBeLessThan(vapourConeStrength(0.98, humid));
  });

  it("needs moist air — a dry day gets no cone at all", () => {
    expect(vapourConeStrength(1, 0)).toBe(0);
    expect(vapourConeStrength(1, 0.2)).toBe(0);
    expect(vapourConeStrength(1, 0.9)).toBeGreaterThan(0.8);
  });

  it("flares like a trumpet bell rather than a straight cone", () => {
    expect(vapourConeRadius(0)).toBe(0);
    expect(vapourConeRadius(1)).toBe(1);
    // Concave profile: the surface leaves the nose nearly parallel to the
    // airframe and flares hard at the back, so mid-span is well inside the
    // straight-cone line.
    expect(vapourConeRadius(0.5)).toBeLessThan(0.5);
    const early = vapourConeRadius(0.5) - vapourConeRadius(0.25);
    const late = vapourConeRadius(1) - vapourConeRadius(0.75);
    expect(late).toBeGreaterThan(early);
  });

  it("rides with the aircraft and fades in and out with the conditions", () => {
    const effect = new SonicBoomEffect();
    const cone = effect.group.getObjectByName("vapour-cone")!;
    const position = new THREE.Vector3(100, 2_000, -50);
    const orientation = new THREE.Quaternion();

    // Subsonic and dry: nothing drawn.
    effect.setVapour(0.6, 0.1, position, orientation, 13.6, 1 / 60);
    expect(cone.visible).toBe(false);

    // Through the barrier in humid air: it builds over a moment, not instantly.
    for (let frame = 0; frame < 60; frame += 1) {
      effect.setVapour(0.99, 0.9, position, orientation, 13.6, 1 / 60);
    }
    expect(cone.visible).toBe(true);
    // Attached to the airframe, not left behind at a crossing point.
    expect(cone.position.distanceTo(position)).toBeLessThan(13.6);

    // Well past the barrier it clears again.
    for (let frame = 0; frame < 180; frame += 1) {
      effect.setVapour(1.6, 0.9, position, orientation, 13.6, 1 / 60);
    }
    expect(cone.visible).toBe(false);
    effect.dispose();
  });

  it("follows the aircraft as it moves instead of staying put", () => {
    const effect = new SonicBoomEffect();
    const cone = effect.group.getObjectByName("vapour-cone")!;
    const orientation = new THREE.Quaternion();
    const start = new THREE.Vector3();
    for (let frame = 0; frame < 30; frame += 1) {
      effect.setVapour(1, 0.9, start, orientation, 13.6, 1 / 60);
    }
    const first = cone.position.clone();
    const later = new THREE.Vector3(0, 0, 5_000);
    effect.setVapour(1, 0.9, later, orientation, 13.6, 1 / 60);
    expect(cone.position.distanceTo(first)).toBeGreaterThan(4_000);
    effect.dispose();
  });
});
