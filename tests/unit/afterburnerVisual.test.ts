import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { ExhaustPlume, glowTexture } from "../../src/effects/ExhaustPlume";
import { sootEmission, wakeEmission } from "../../src/effects/SootEmission";
import {
  ExhaustSmokeParticleField,
  particlePosition
} from "../../src/effects/ExhaustSmokeParticleField";
import { ExhaustSystem } from "../../src/effects/ExhaustSystem";
import { engineVisualsFor } from "../../src/aircraft/EngineVisuals";
import { getAircraftById } from "../../src/data/aircraft";

const raptor = getAircraftById("f-22-raptor");

function plume(): ExhaustPlume {
  return new ExhaustPlume(
    "test",
    {
      nozzleRadius: 0.42,
      length: 11.5,
      spread: 2.6,
      shockSpacing: 1.15,
      shockIntensity: 0.85,
      turbulence: 0.9,
      afterburnerIntensity: 1,
      variableNozzle: true,
      nozzleAspect: 1.9
    },
    glowTexture()
  );
}

function uniforms(effect: ExhaustPlume): Record<string, THREE.IUniform> {
  const mesh = effect.group.getObjectByName("test-plume") as THREE.Mesh<
    THREE.BufferGeometry,
    THREE.ShaderMaterial
  >;
  return mesh.material.uniforms;
}

describe("engine hardpoints", () => {
  it("gives a twin-engine fighter two separate nozzles either side of the centreline", () => {
    const config = engineVisualsFor(raptor);
    expect(config.count).toBe(2);
    expect(config.hardpoints).toHaveLength(2);
    const [left, right] = config.hardpoints;
    expect(left.x).toBeLessThan(0);
    expect(right.x).toBeGreaterThan(0);
    // Aft of the centre of gravity, not at it.
    expect(left.z).toBeLessThan(-3);
    expect(right.z).toBeCloseTo(left.z, 5);
  });

  it("keeps a modern fighter essentially smokeless", () => {
    expect(engineVisualsFor(raptor).smokeTendency).toBeLessThan(0.15);
  });

  it("gives the F-22 its rectangular vectoring exit rather than a round nozzle", () => {
    expect(engineVisualsFor(raptor).nozzleAspect).toBeGreaterThan(1.5);
    // Anything without a known shaped exit stays axisymmetric.
    expect(engineVisualsFor(getAircraftById("airbus-a380-passenger-jet")).nozzleAspect).toBe(1);
  });

  it("keeps the vent flattened as the petals open under reheat", () => {
    const effect = plume();
    const lip = effect.group.getObjectByName("test-lip") as THREE.Mesh;
    const dry = lip.scale.y / lip.scale.x;
    // Reheat opens the petals; it must not round the slot back into a circle.
    effect.update(1, 1, 0, 1, 0.9, 0, 20, 2, 0);
    expect(lip.scale.x).toBeGreaterThan(1);
    expect(lip.scale.y / lip.scale.x).toBeCloseTo(dry, 5);
    expect(dry).toBeLessThan(0.8);
    effect.dispose();
  });

  it("hangs transport engines out along the wing instead of at the tail", () => {
    const airliner = getAircraftById("airbus-a380-passenger-jet");
    expect(airliner.tags).toContain("airliner");
    const config = engineVisualsFor(airliner);
    expect(config.count).toBe(4);
    const spread = Math.max(...config.hardpoints.map((point) => Math.abs(point.x)));
    // Pods out along the wing, not a pair of nozzles on the centreline.
    expect(spread).toBeGreaterThan(config.nozzleRadius * 6);
  });
});

describe("halo texture", () => {
  it("premultiplies the falloff into RGB so the sprite is never a white square", () => {
    // The sprite composites with premultipliedAlpha, and three's sprite shader
    // has no premultiplied_alpha_fragment chunk — it only flips the blend
    // factor to One. So whatever sits in RGB is added at full strength across
    // the entire quad. With a flat white RGB that drew a hard white rectangle
    // behind every nozzle; the falloff has to be in the colour channels.
    const texture = glowTexture();
    const { data, width, height } = texture.image as {
      data: Uint8Array;
      width: number;
      height: number;
    };

    const at = (x: number, y: number) => {
      const offset = (y * width + x) * 4;
      return {
        r: data[offset],
        g: data[offset + 1],
        b: data[offset + 2],
        a: data[offset + 3]
      };
    };

    // A corner is outside the radial falloff entirely: it must add no light.
    const corner = at(0, 0);
    expect(corner.r).toBe(0);
    expect(corner.g).toBe(0);
    expect(corner.b).toBe(0);

    // The centre is the bright core.
    const centre = at(width >> 1, height >> 1);
    expect(centre.r).toBeGreaterThan(200);

    // …and it falls off monotonically on the way out, rather than holding a
    // constant value to the edge of the quad.
    const mid = at(Math.round(width * 0.75), height >> 1);
    expect(mid.r).toBeLessThan(centre.r);
    expect(mid.r).toBeGreaterThanOrEqual(corner.r);

    // Every texel must be premultiplied: colour never exceeds coverage, or the
    // difference is exactly the light that leaks out as a square.
    for (let index = 0; index < data.length; index += 4) {
      expect(data[index]).toBeLessThanOrEqual(data[index + 3]);
    }
  });
});

describe("exhaust plume", () => {
  it("stays completely dark with the engines shut down", () => {
    const effect = plume();
    effect.update(0, 0, 0, 1, 0, 0, 20, 2, 0);
    const mesh = effect.group.getObjectByName("test-plume") as THREE.Mesh;
    expect(mesh.visible).toBe(false);
    expect((effect.group.getObjectByName("test-light") as THREE.PointLight).intensity).toBe(0);
    expect(effect.length).toBe(0);
    effect.dispose();
  });

  it("grows continuously with the burner rather than switching on", () => {
    const effect = plume();
    const lengths: number[] = [];
    for (const reheat of [0, 0.25, 0.5, 0.75, 1]) {
      effect.update(reheat, 1, 0, 1, 0.9, 1, 20, 2, 0);
      lengths.push(effect.length);
    }
    for (let index = 1; index < lengths.length; index += 1) {
      expect(lengths[index]).toBeGreaterThan(lengths[index - 1]);
    }
    // Military power is a short hot core; full reheat is several times longer.
    expect(lengths[4]).toBeGreaterThan(lengths[0] * 4);
    effect.dispose();
  });

  it("drives the shader from engine state, not from a keypress", () => {
    const effect = plume();
    effect.update(1, 1, 0.4, 0.35, 1.8, 3, 24, 3, 0);
    const values = uniforms(effect);
    expect(values.uReheat.value).toBe(1);
    expect(values.uIgnition.value).toBeCloseTo(0.4, 6);
    expect(values.uDensity.value).toBeCloseTo(0.35, 6);
    expect(values.uSteps.value).toBe(24);
    expect(values.uOctaves.value).toBe(3);
    // Thin air lets the jet expand further before it mixes out.
    const thin = effect.length;
    effect.update(1, 1, 0, 1, 1.8, 3, 24, 3, 0);
    expect(thin).toBeGreaterThan(effect.length);
    effect.dispose();
  });

  it("runs the turbulence field downstream faster under reheat", () => {
    const effect = plume();
    effect.update(0.1, 1, 0, 1, 0, 0, 20, 2, 0);
    const idle = uniforms(effect).uFlowSpeed.value as number;
    effect.update(1, 1, 0, 1, 0, 0, 20, 2, 0);
    const full = uniforms(effect).uFlowSpeed.value as number;
    expect(full).toBeGreaterThan(idle * 1.5);
    effect.dispose();
  });

  it("keeps the halo small in daylight and lets it breathe at night", () => {
    const effect = plume();
    effect.update(1, 1, 0, 1, 0.9, 0, 20, 2, 1);
    const glow = effect.group.getObjectByName("test-glow") as THREE.Sprite;
    const day = glow.material.opacity;
    effect.update(1, 1, 0, 1, 0.9, 0, 20, 2, 0);
    expect(glow.material.opacity).toBeGreaterThan(day * 2);
    expect(glow.material.opacity).toBeLessThanOrEqual(1);
    effect.dispose();
  });

  it("keeps the burner glow inside the vent rather than around the airframe", () => {
    // The halo is a camera-facing sprite with no knowledge of where the
    // airframe is, so its size is the only thing stopping it painting light
    // over the back of the aircraft. At six nozzle-radii it was wider than the
    // gap between the two engines and the burner appeared to glow around the
    // model instead of out of its exhausts.
    const nozzleRadius = 0.42;
    const effect = plume();
    const glow = effect.group.getObjectByName("test-glow") as THREE.Sprite;

    effect.update(1, 1, 0, 1, 0.9, 0, 20, 2, 0);
    expect(glow.scale.x).toBeLessThan(nozzleRadius * 2.2);
    // Flattened onto the rectangular vent, like everything else at the exit.
    expect(glow.scale.y).toBeLessThan(glow.scale.x);
    // Seated in the exit plane, not floating behind the aircraft.
    expect(Math.abs(glow.position.z)).toBeLessThan(nozzleRadius * 0.25);

    // It grows with reheat, but never out to the old free-floating size.
    effect.update(0.1, 1, 0, 1, 0.9, 0, 20, 2, 0);
    const idle = glow.scale.x;
    effect.update(1, 1, 0, 1, 0.9, 0, 20, 2, 0);
    expect(glow.scale.x).toBeGreaterThan(idle);
    effect.dispose();
  });

  it("drops the volume but keeps the engine cue at extreme range", () => {
    const effect = plume();
    effect.update(1, 1, 0, 1, 0.9, 0, 0, 2, 0);
    expect((effect.group.getObjectByName("test-plume") as THREE.Mesh).visible).toBe(false);
    expect((effect.group.getObjectByName("test-glow") as THREE.Sprite).visible).toBe(true);
    effect.dispose();
  });
});

describe("engine soot", () => {
  const nozzles = [new THREE.Vector3(), new THREE.Vector3(1, 0, 0)];
  const aft = new THREE.Vector3(0, 0, -1);

  it("bounds the particle field", () => {
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 256 });
    const velocity = new THREE.Vector3(0, 0, 200);
    for (let frame = 0; frame < 2_000; frame += 1) {
      smoke.emit(1 / 60, 1, nozzles, aft, velocity, 90, 1);
      smoke.update(1 / 60, new THREE.Vector3());
    }
    expect(smoke.activeCount).toBeLessThanOrEqual(smoke.particleCapacity);
    expect(smoke.particleCapacity).toBe(256);
    smoke.dispose();
  });

  it("leaves emitted soot behind in the world instead of towing it", () => {
    // The GPU derives position, so this asserts against the closed form the
    // shader implements — see `particlePosition`.
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 64 });
    const nozzle = new THREE.Vector3(0, 0, 0);
    smoke.emit(1, 1, [nozzle], aft, new THREE.Vector3(0, 0, 180), 60, 1);
    smoke.update(1 / 60, new THREE.Vector3());

    const particle = smoke.readParticle(0);
    const still = new THREE.Vector3();
    const at = (age: number) =>
      particlePosition(particle.spawn, particle.velocity, still, smoke.drag, age);

    const start = at(0);
    const gapAtBirth = start.distanceTo(nozzle);

    // Half a second later the aircraft has flown 90 m. The puff has to fall
    // behind it, not be towed along at the same speed.
    const later = at(0.5);
    nozzle.set(0, 0, 90);
    expect(later.distanceTo(nozzle)).toBeGreaterThan(gapAtBirth + 20);
    expect(later.z).toBeLessThan(nozzle.z);
    // …and it is still moving forwards through the air, not parked in place.
    expect(later.z).toBeGreaterThan(start.z);
    smoke.dispose();
  });

  it("joins the surrounding air mass rather than coasting forever", () => {
    // Entrainment: a puff released into moving air asymptotically takes the
    // wind's velocity. Without it the plume outruns the aircraft downstream.
    const spawn = new THREE.Vector3();
    const velocity = new THREE.Vector3(0, 0, 200);
    const wind = new THREE.Vector3(10, 0, 0);
    const early = particlePosition(spawn, velocity, wind, 1.5, 1);
    const late = particlePosition(spawn, velocity, wind, 1.5, 8);
    const drift = new THREE.Vector3().subVectors(late, early);
    // Over the last seven seconds it has essentially been carried by the wind.
    expect(drift.x).toBeGreaterThan(60);
    expect(drift.z).toBeLessThan(30);
  });

  it("makes soot a transient of throttle movement, not a permanent trail", () => {
    const steady = sootEmission(0.06, 0.9, 0, 0, 1);
    const slam = sootEmission(0.06, 0.9, 1.4, 0.9, 1);
    expect(steady).toBeLessThan(0.1);
    expect(slam).toBeGreaterThan(steady * 3);
    // Thin air produces almost none of it.
    expect(sootEmission(0.06, 0.9, 1.4, 0.9, 0.08)).toBeLessThan(slam * 0.2);
  });

  it("leaves a clean engine essentially smokeless at steady power", () => {
    const clean = sootEmission(0.06, 0.95, 0, 0, 1);
    const classic = sootEmission(0.5, 0.95, 0, 0, 1);
    expect(clean).toBeLessThan(0.01);
    // A dirty old turbojet must still smoke — this is a separation, not a
    // global reduction that makes every engine clean.
    expect(classic).toBeGreaterThan(0.3);
    expect(classic).toBeGreaterThan(clean * 30);
  });

  it("emits almost no particles for a clean engine, and plenty for a dirty one", () => {
    // Measured as total visible density, not pool occupancy: one particle at
    // half a percent opacity is not smoke, and counting slots would fail this
    // for a plume nobody can see.
    const visibleDensity = (tendency: number): number => {
      const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 1_024 });
      const rate = sootEmission(tendency, 0.95, 0, 0, 1);
      // Ten seconds of steady cruise at full dry power.
      for (let frame = 0; frame < 600; frame += 1) {
        smoke.emit(1 / 60, rate, nozzles, aft, new THREE.Vector3(0, 0, 200), 90, 1);
        smoke.update(1 / 60, new THREE.Vector3());
      }
      let total = 0;
      for (let index = 0; index < smoke.particleCapacity; index += 1) {
        const particle = smoke.readParticle(index);
        const age = smoke.clock - particle.birth;
        if (age >= 0 && age < particle.lifetime) total += particle.density;
      }
      smoke.dispose();
      return total;
    };

    expect(visibleDensity(0.06)).toBeLessThan(0.05);
    expect(visibleDensity(0.5)).toBeGreaterThan(5);
  });

  it("still shows a slam acceleration on a clean engine", () => {
    // Soot is a transient, and suppressing the transient too would be the
    // opposite error: a visible puff on a throttle slam is real.
    expect(sootEmission(0.06, 0.9, 1.4, 0.9, 1)).toBeGreaterThan(0.15);
  });

  it("spreads particles across three overlapping scales in one field", () => {
    // Micro filaments, meso rolling structures, macro downstream billows —
    // one geometry and one draw call, so they blend into a single plume
    // instead of reading as three stacked systems.
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 512 });
    for (let frame = 0; frame < 120; frame += 1) {
      smoke.emit(1 / 60, 1, nozzles, aft, new THREE.Vector3(0, 0, 200), 90, 1);
      smoke.update(1 / 60, new THREE.Vector3());
    }
    const classes = new Set<number>();
    for (let index = 0; index < smoke.particleCapacity; index += 1) {
      const particle = smoke.readParticle(index);
      if (particle.lifetime > 0 && particle.birth >= 0) classes.add(particle.scaleClass);
    }
    expect(classes.size).toBe(3);
    // And one mesh, not three.
    expect(smoke.group.children).toHaveLength(1);
    smoke.dispose();
  });

  it("draws no solid geometry — soft quads, not icosahedra", () => {
    // The defect this milestone exists to remove: a lit convex lump reads as a
    // ball at every opacity, and a row of them reads as a string of beads.
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 64 });
    const mesh = smoke.group.children[0] as THREE.Mesh;
    expect(mesh).not.toBeInstanceOf(THREE.InstancedMesh);
    expect(mesh.geometry).toBeInstanceOf(THREE.InstancedBufferGeometry);
    // Two triangles per particle.
    expect(mesh.geometry.getAttribute("position").count).toBe(6);
    const material = mesh.material as THREE.ShaderMaterial;
    expect(material.transparent).toBe(true);
    // Depth-tested so the airframe occludes it, non-writing so overlapping
    // particles blend through each other instead of punching holes.
    expect(material.depthTest).toBe(true);
    expect(material.depthWrite).toBe(false);
    smoke.dispose();
  });

  it("keeps the shader clock resolvable over a long session", () => {
    // A float clock that only counts up eventually cannot resolve a frame, and
    // every particle in the field starts quantising into steps.
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 64 });
    for (let step = 0; step < 400; step += 1) smoke.update(1, new THREE.Vector3());
    expect(smoke.clock).toBeLessThan(400);
    expect(smoke.clock).toBeGreaterThan(0);
    smoke.dispose();
  });
});

describe("the clean hot wake", () => {
  it("runs on engine power, not on soot", () => {
    // A smokeless engine at full reheat has a strong wake and no particulate
    // whatsoever, so the two must not share a driver.
    const clean = sootEmission(0.06, 1, 0, 0, 1);
    const wake = wakeEmission(1, 1, 0.9, 1);
    expect(clean).toBeLessThan(0.02);
    expect(wake).toBeGreaterThan(0.8);
  });

  it("fades away with power and with thin air", () => {
    expect(wakeEmission(0.1, 0, 0.3, 1)).toBeLessThan(0.15);
    expect(wakeEmission(1, 1, 0.9, 0.08)).toBeLessThan(wakeEmission(1, 1, 0.9, 1) * 0.2);
  });

  it("is pale and nearly transparent rather than dark particulate", () => {
    const wake = new ExhaustSmokeParticleField({ mode: "wake", capacity: 64 });
    const soot = new ExhaustSmokeParticleField({ mode: "soot", capacity: 64 });
    const wakeMaterial = (wake.group.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
    const sootMaterial = (soot.group.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;

    expect(wakeMaterial.uniforms.uOpacity.value)
      .toBeLessThan(sootMaterial.uniforms.uOpacity.value * 0.25);
    // Pale, not near-black: this must never read as smoke on a clean engine.
    // Compared against each other rather than against an absolute threshold,
    // because three converts these to linear and the sRGB hex is not the
    // number stored here.
    const wakeColour = wakeMaterial.uniforms.uDenseColor.value as THREE.Color;
    const sootColour = sootMaterial.uniforms.uDenseColor.value as THREE.Color;
    expect(wakeColour.r).toBeGreaterThan(sootColour.r * 8);
    expect(wakeColour.b).toBeGreaterThan(sootColour.b * 8);
    wake.dispose();
    soot.dispose();
  });
});

describe("smoke is lit by the sky rather than hard-coded", () => {
  it("takes the sun and sky colours it is given", () => {
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 64 });
    const material = (smoke.group.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
    smoke.setLighting(new THREE.Color(0xff8844), new THREE.Color(0x223355), 1);
    expect((material.uniforms.uSunColor.value as THREE.Color).getHex()).toBe(0xff8844);
    expect((material.uniforms.uSkyColor.value as THREE.Color).getHex()).toBe(0x223355);
    // At night the sun contributes nothing.
    smoke.setLighting(new THREE.Color(0xff8844), new THREE.Color(0x000011), 0);
    expect((material.uniforms.uSunColor.value as THREE.Color).getHex()).toBe(0x000000);
    smoke.dispose();
  });
});

describe("exhaust system", () => {
  it("builds one plume per engine and reports its length", () => {
    const system = new ExhaustSystem(raptor, "high");
    expect(system.group.children).toHaveLength(2);

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    camera.position.set(0, 3, 20);
    camera.updateMatrixWorld();
    const drive = {
      throttle: 1,
      afterburner: 1,
      mach: 1.2,
      densityRatio: 1,
      velocity: new THREE.Vector3(0, 0, 300),
      wind: new THREE.Vector3(),
      daylight: 0.6,
      shutdown: false,
      nozzlePitch: 0
    };
    system.update(1 / 60, 1, drive, new THREE.Vector3(), new THREE.Quaternion(), camera);
    expect(system.plumeLength).toBeGreaterThan(5);

    drive.afterburner = 0;
    drive.throttle = 0;
    system.update(1 / 60, 2, drive, new THREE.Vector3(), new THREE.Quaternion(), camera);
    expect(system.plumeLength).toBe(0);
    system.dispose();
  });

  it("stops drawing the volume once the aircraft is a kilometre away", () => {
    const system = new ExhaustSystem(raptor, "high");
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    camera.position.set(0, 0, 3_000);
    camera.updateMatrixWorld();
    system.update(
      1 / 60,
      1,
      {
        throttle: 1,
        afterburner: 1,
        mach: 1,
        densityRatio: 1,
        velocity: new THREE.Vector3(),
        wind: new THREE.Vector3(),
        daylight: 0,
        shutdown: false,
        nozzlePitch: 0
      },
      new THREE.Vector3(),
      new THREE.Quaternion(),
      camera
    );
    const volume = system.group.children[0].getObjectByName("exhaust-0-plume") as THREE.Mesh;
    const halo = system.group.children[0].getObjectByName("exhaust-0-glow") as THREE.Sprite;
    expect(volume.visible).toBe(false);
    expect(halo.visible).toBe(true);
    system.dispose();
  });

  it("shuts the engines down with the aircraft", () => {
    const system = new ExhaustSystem(raptor, "high");
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
    camera.position.set(0, 3, 20);
    camera.updateMatrixWorld();
    system.update(
      1 / 60,
      1,
      {
        throttle: 1,
        afterburner: 1,
        mach: 1,
        densityRatio: 1,
        velocity: new THREE.Vector3(),
        wind: new THREE.Vector3(),
        daylight: 0,
        shutdown: true,
        nozzlePitch: 0
      },
      new THREE.Vector3(),
      new THREE.Quaternion(),
      camera
    );
    expect(system.plumeLength).toBe(0);
    system.dispose();
  });
});
