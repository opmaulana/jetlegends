import * as THREE from "three";
import { rebaseRenderPosition } from "../game/FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";

/**
 * Combustion soot, as a world-space phenomenon.
 *
 * ## Why this is not the contrail system
 *
 * A contrail is water vapour condensing in cold, thin air behind *any* engine
 * that is running; soot is unburnt carbon, and whether an engine makes it
 * depends on the engine. They form under opposite conditions — contrails high
 * and cold, soot low and dense — and drawing one with the other's rules is how
 * you end up with a stealth fighter trailing black smoke at 40,000 ft.
 *
 * ## Why the particles belong to the world
 *
 * Exhaust that stays parented to the aircraft is exhaust that turns with it: at
 * 500 kt a hard reversal drags the whole trail round like a ribbon on a stick.
 * Once a puff has left the nozzle it is a piece of atmosphere. Each one is
 * emitted with the aircraft's velocity *plus* the jet's, and from then on it
 * only knows about wind, buoyancy and its own expansion — so the aircraft flies
 * out from in front of its own smoke, which is what it looks like.
 */

/** Fixed pool. Bounded by construction, never grown, never reallocated. */
export const MAX_SMOKE_PARTICLES = 128;

interface SmokeParticle {
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  /** Unit direction the puff was travelling when it was born, for the stretch. */
  readonly axis: THREE.Vector3;
  age: number;
  lifetime: number;
  size: number;
  /** How elongated the puff still is; decays as it loses its jet velocity. */
  stretch: number;
  opacity: number;
  seed: number;
  active: boolean;
}

/** Soot expands as it mixes and cools; the growth is fast then slows. */
export function sootExpansion(age: number, lifetime: number): number {
  const t = THREE.MathUtils.clamp(age / Math.max(0.001, lifetime), 0, 1);
  return 1 + 5.5 * Math.sqrt(t);
}

/** Fade in over the first instants, then disperse. */
export function sootOpacity(age: number, lifetime: number): number {
  const t = THREE.MathUtils.clamp(age / Math.max(0.001, lifetime), 0, 1);
  return THREE.MathUtils.smoothstep(t, 0, 0.06) * (1 - THREE.MathUtils.smoothstep(t, 0.3, 1));
}

/**
 * How much soot an engine is making right now.
 *
 * Steady-state output is small for anything modern; the visible smoke from a
 * jet is overwhelmingly a *transient* — a slam acceleration or the burner
 * lighting, where the fuel schedule runs briefly rich. Air density gates the
 * whole thing, so the same throttle movement at 40,000 ft produces almost
 * nothing.
 */
export function sootEmission(
  tendency: number,
  throttle: number,
  throttleRate: number,
  reheatRate: number,
  densityRatio: number
): number {
  const transient = THREE.MathUtils.clamp(
    Math.abs(throttleRate) * 1.1 + Math.abs(reheatRate) * 0.85,
    0,
    1
  );
  // Steady output is *quadratic* in tendency, not linear.
  //
  // Linear made the difference between a smokeless engine and a dirty one a
  // matter of degree, and the F-22 sat at a low-but-permanently-visible 0.06 —
  // which, once it reached the emitter's own floors below, became a continuous
  // string of dark puffs behind an aircraft whose defining exhaust
  // characteristic is that it does not make any. Squaring separates the cases
  // instead of scaling them: 0.06 becomes 0.006 and disappears, while a classic
  // turbojet at 0.5 stays at 0.4 and still smokes the way it should.
  const steady = tendency * tendency * 1.6 * THREE.MathUtils.smoothstep(throttle, 0.22, 0.95);
  // The transient stays linear. A slam acceleration briefly running the fuel
  // schedule rich is real on a clean engine too — it is just brief, which is
  // exactly what makes it read as an event rather than as a trail.
  const puff = tendency * 4 * transient;
  return THREE.MathUtils.clamp((steady + puff) * THREE.MathUtils.clamp(densityRatio, 0, 1), 0, 1);
}

export class EngineSmoke {
  readonly group = new THREE.Group();

  private readonly particles: SmokeParticle[] = [];
  private readonly geometry: THREE.IcosahedronGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly mesh: THREE.InstancedMesh;
  private readonly alpha: THREE.InstancedBufferAttribute;
  private readonly dummy = new THREE.Object3D();
  private readonly orientation = new THREE.Quaternion();
  private readonly forward = new THREE.Vector3(0, 0, 1);
  private readonly scratch = new THREE.Vector3();
  private next = 0;
  private serial = 1;
  private carry = 0;
  private live = 0;

  /** Live particles, for the telemetry panel and the pool-bound test. */
  get activeCount(): number {
    return this.live;
  }

  constructor() {
    for (let index = 0; index < MAX_SMOKE_PARTICLES; index += 1) {
      this.particles.push({
        position: new THREE.Vector3(),
        velocity: new THREE.Vector3(),
        axis: new THREE.Vector3(0, 0, 1),
        age: 0,
        lifetime: 1,
        size: 1,
        stretch: 1,
        opacity: 0,
        seed: 0,
        active: false
      });
    }

    this.geometry = new THREE.IcosahedronGeometry(1, 1);
    this.alpha = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SMOKE_PARTICLES), 1);
    this.alpha.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute("puffAlpha", this.alpha);

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      uniforms: {
        uSootColor: { value: new THREE.Color(0x2a2a2c) }
      },
      vertexShader: /* glsl */ `
        attribute float puffAlpha;
        varying float vAlpha;
        varying vec3 vNormalView;
        varying vec3 vViewDirection;
        varying vec3 vVolumePosition;

        void main() {
          vec4 instancePosition = instanceMatrix * vec4(position, 1.0);
          vec4 viewPosition = modelViewMatrix * instancePosition;
          vAlpha = puffAlpha;
          vNormalView = normalize(normalMatrix * mat3(instanceMatrix) * normal);
          vViewDirection = normalize(-viewPosition.xyz);
          vVolumePosition = position;
          gl_Position = projectionMatrix * viewPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSootColor;
        varying float vAlpha;
        varying vec3 vNormalView;
        varying vec3 vViewDirection;
        varying vec3 vVolumePosition;

        float hash31(vec3 p) {
          p = fract(p * 0.1031);
          p += dot(p, p.yzx + 33.33);
          return fract((p.x + p.y) * p.z);
        }

        void main() {
          float softVolume = pow(clamp(abs(dot(vNormalView, vViewDirection)), 0.0, 1.0), 0.7);
          float billow = 0.6 + hash31(floor((vVolumePosition + 1.0) * 5.0)) * 0.4;
          float opacity = min(1.0, vAlpha * softVolume * billow * 1.25);
          if (opacity < 0.006) discard;
          gl_FragColor = vec4(uSootColor * (0.65 + softVolume * 0.45), opacity);
        }
      `
    });

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, MAX_SMOKE_PARTICLES);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.group.add(this.mesh);
    this.reset();
  }

  reset(): void {
    this.next = 0;
    this.carry = 0;
    this.live = 0;
    for (let index = 0; index < this.particles.length; index += 1) {
      this.particles[index].active = false;
      this.alpha.setX(index, 0);
      this.hide(index);
    }
    this.alpha.needsUpdate = true;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  /** Carry every live puff into a new floating-origin frame. */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    for (const particle of this.particles) {
      if (particle.active) {
        rebaseRenderPosition(particle.position, oldOrigin, newOrigin, particle.position);
      }
    }
  }

  /**
   * Release soot for one frame.
   *
   * @param rate 0..1 from `sootEmission`.
   * @param nozzles World-space nozzle positions.
   * @param exhaustDirection Unit vector the jet is pointing, world space.
   * @param aircraftVelocity World velocity of the aircraft, m/s.
   * @param jetSpeed Exhaust velocity relative to the aircraft, m/s.
   */
  emit(
    dt: number,
    rate: number,
    nozzles: readonly THREE.Vector3[],
    exhaustDirection: THREE.Vector3,
    aircraftVelocity: THREE.Vector3,
    jetSpeed: number,
    scale: number
  ): void {
    if (rate <= 0.004 || nozzles.length === 0) {
      this.carry = 0;
      return;
    }
    // Emission is time-based with a carried remainder, so density does not
    // depend on frame rate — the same failure the contrail system had to fix.
    //
    // Strictly proportional to rate, with **no floor**. The floor used to be
    // six puffs a second regardless of how clean the engine was, which meant
    // the rate argument barely mattered: a smokeless F119 and a smoky old
    // turbojet emitted almost the same number of particles, and the F-22 towed
    // a permanent row of dark blobs. A clean engine must emit approximately
    // nothing, and "approximately nothing" has to include the count.
    const perSecond = rate * 44;
    this.carry += perSecond * dt;
    const count = Math.min(6, Math.floor(this.carry));
    this.carry -= count;

    for (let index = 0; index < count; index += 1) {
      const nozzle = nozzles[index % nozzles.length];
      this.spawn(nozzle, exhaustDirection, aircraftVelocity, jetSpeed, rate, scale);
    }
  }

  private spawn(
    nozzle: THREE.Vector3,
    exhaustDirection: THREE.Vector3,
    aircraftVelocity: THREE.Vector3,
    jetSpeed: number,
    rate: number,
    scale: number
  ): void {
    const particle = this.particles[this.next];
    if (!particle.active) this.live += 1;
    this.next = (this.next + 1) % MAX_SMOKE_PARTICLES;

    const seed = this.serial * 0.61803398875;
    this.serial += 1;

    particle.position.copy(nozzle);
    // Inherit the aircraft's velocity and the jet's. The puff therefore leaves
    // the engine at the speed the gas actually leaves it, and is immediately
    // moving through the air rather than being dragged along by the airframe.
    particle.velocity
      .copy(aircraftVelocity)
      .addScaledVector(exhaustDirection, jetSpeed);
    particle.velocity.x += Math.sin(seed * 17.3) * 1.6;
    particle.velocity.y += Math.sin(seed * 9.7) * 1.1;
    particle.velocity.z += Math.cos(seed * 13.1) * 1.6;
    particle.axis.copy(exhaustDirection);
    particle.age = 0;
    particle.lifetime = 2.6 + rate * 2.4;
    particle.size = scale * (0.16 + rate * 0.22);
    particle.stretch = 2.4 + Math.min(6, jetSpeed / 42);
    // Proportional to rate, again with no floor. A 0.22 baseline meant every
    // puff the emitter produced was a quarter-opaque dark grey sprite however
    // clean the engine was — the second half of the blob defect, and the reason
    // dropping the particle count alone would not have fixed it.
    particle.opacity = THREE.MathUtils.clamp(rate * 0.95, 0, 0.85);
    particle.seed = seed;
    particle.active = true;
  }

  /**
   * Age every live puff.
   *
   * @param wind World-space wind, m/s.
   * @param airDrag How quickly a puff loses its birth velocity to the air.
   */
  update(dt: number, wind: THREE.Vector3, airDrag = 1.6): void {
    const step = Math.min(dt, 0.05);
    let live = 0;
    for (let index = 0; index < this.particles.length; index += 1) {
      const particle = this.particles[index];
      if (!particle.active) {
        this.alpha.setX(index, 0);
        continue;
      }

      particle.age += step;
      if (particle.age >= particle.lifetime) {
        particle.active = false;
        this.alpha.setX(index, 0);
        this.hide(index);
        continue;
      }
      live += 1;

      // Bleed the jet velocity away toward the local air mass, then let hot
      // soot rise a little before it cools and neutralises.
      const decay = 1 - Math.exp(-airDrag * step);
      this.scratch.copy(wind).sub(particle.velocity).multiplyScalar(decay);
      particle.velocity.add(this.scratch);
      const buoyancy = 1.4 * (1 - THREE.MathUtils.clamp(particle.age / particle.lifetime, 0, 1));
      particle.velocity.y += buoyancy * step;
      particle.position.addScaledVector(particle.velocity, step);

      // The puff starts as a streak along the jet and rounds off as it slows.
      particle.stretch = THREE.MathUtils.lerp(particle.stretch, 1, decay);

      const growth = sootExpansion(particle.age, particle.lifetime);
      const radius = particle.size * growth;
      this.orientation.setFromUnitVectors(this.forward, particle.axis);
      this.dummy.position.copy(particle.position);
      this.dummy.quaternion.copy(this.orientation);
      this.dummy.scale.set(radius, radius, radius * particle.stretch);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(index, this.dummy.matrix);
      this.alpha.setX(index, particle.opacity * sootOpacity(particle.age, particle.lifetime));
    }
    this.live = live;
    this.alpha.needsUpdate = true;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  private hide(index: number): void {
    this.dummy.position.set(0, -1_000_000, 0);
    this.dummy.quaternion.identity();
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(index, this.dummy.matrix);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
