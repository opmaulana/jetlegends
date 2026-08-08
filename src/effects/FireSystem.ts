import * as THREE from "three";

const MAX_PARTICLES = 900;

/** Particle roles. Fire is additive and short-lived; smoke is dark and rises. */
const KIND_FIRE = 0;
const KIND_SMOKE = 1;
const KIND_DEBRIS = 2;

/**
 * Fire, smoke and debris for crashes.
 *
 * A wreck burns rather than puffing once: the impact throws a fireball and
 * debris, then a sustained emitter keeps rolling flame at the crash site and
 * lofts a smoke column that leans downwind and widens as it rises.
 *
 * All three particle roles share one buffer and one draw call. The fragment
 * shader branches on the role, which keeps a burning wreck at a single draw
 * call rather than three separate systems.
 */
export class FireSystem {
  readonly points: THREE.Points;

  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly positions: Float32Array;
  private readonly velocities: Float32Array;
  private readonly ages: Float32Array;
  private readonly lifetimes: Float32Array;
  private readonly sizes: Float32Array;
  private readonly kinds: Float32Array;
  private readonly seeds: Float32Array;
  private cursor = 0;

  /** Active sustained fire, if any. */
  private fireOrigin: THREE.Vector3 | null = null;
  private fireIntensity = 0;
  private emitAccumulator = 0;
  private readonly wind = new THREE.Vector3();

  constructor() {
    this.positions = new Float32Array(MAX_PARTICLES * 3);
    this.velocities = new Float32Array(MAX_PARTICLES * 3);
    this.ages = new Float32Array(MAX_PARTICLES);
    this.lifetimes = new Float32Array(MAX_PARTICLES).fill(1);
    this.sizes = new Float32Array(MAX_PARTICLES);
    this.kinds = new Float32Array(MAX_PARTICLES);
    this.seeds = new Float32Array(MAX_PARTICLES);
    // Start everything dead.
    this.ages.fill(Number.MAX_VALUE);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3));
    this.geometry.setAttribute("age", new THREE.BufferAttribute(this.ages, 1));
    this.geometry.setAttribute("lifetime", new THREE.BufferAttribute(this.lifetimes, 1));
    this.geometry.setAttribute("size", new THREE.BufferAttribute(this.sizes, 1));
    this.geometry.setAttribute("kind", new THREE.BufferAttribute(this.kinds, 1));
    this.geometry.setAttribute("seed", new THREE.BufferAttribute(this.seeds, 1));
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      // Normal blending: additive smoke would glow instead of darkening the sky.
      blending: THREE.NormalBlending,
      uniforms: {},
      vertexShader: /* glsl */ `
        attribute float age;
        attribute float lifetime;
        attribute float size;
        attribute float kind;
        attribute float seed;

        varying float vLife;
        varying float vKind;
        varying float vSeed;

        void main() {
          vLife = clamp(age / max(lifetime, 0.001), 0.0, 1.0);
          vKind = kind;
          vSeed = seed;

          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          // Smoke billows outward as it ages; fire shrinks as it burns out.
          float growth = kind > 0.5 ? (0.35 + vLife * 2.6) : (1.25 - vLife * 0.55);
          gl_PointSize = size * growth * (340.0 / max(-mvPosition.z, 1.0));
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        varying float vLife;
        varying float vKind;
        varying float vSeed;

        float hash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }

        void main() {
          vec2 uv = gl_PointCoord - 0.5;
          float d = length(uv);
          if (d > 0.5 || vLife >= 1.0) discard;

          if (vKind > 1.5) {
            // Debris: small, hard, dark embers.
            float core = smoothstep(0.5, 0.2, d);
            gl_FragColor = vec4(vec3(0.25, 0.18, 0.14), core * (1.0 - vLife));
            return;
          }

          if (vKind > 0.5) {
            // Smoke: soft, dark grey, fading as it disperses. Slightly warmer
            // early on where it is still lit by the fire beneath.
            float soft = smoothstep(0.5, 0.02, d);
            vec3 lit = vec3(0.28, 0.24, 0.22);
            vec3 cold = vec3(0.13, 0.13, 0.14);
            vec3 color = mix(lit, cold, smoothstep(0.0, 0.5, vLife));
            float alpha = soft * (1.0 - vLife) * 0.42;
            gl_FragColor = vec4(color, alpha);
            return;
          }

          // Fire: white-hot centre through orange to deep red at the edge, with
          // a noisy alpha so the flame licks rather than reading as a disc.
          float soft = smoothstep(0.5, 0.05, d);
          float flicker = 0.75 + 0.25 * hash(vec2(vSeed, floor(vLife * 14.0)));
          vec3 hot = vec3(1.0, 0.94, 0.62);
          vec3 mid = vec3(1.0, 0.46, 0.10);
          vec3 low = vec3(0.65, 0.11, 0.03);
          vec3 color = mix(hot, mid, smoothstep(0.0, 0.4, vLife + d * 0.6));
          color = mix(color, low, smoothstep(0.45, 1.0, vLife + d * 0.5));
          float alpha = soft * (1.0 - vLife * vLife) * flicker;
          gl_FragColor = vec4(color, alpha);
        }
      `
    });

    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 7;
    this.points.name = "fire";
  }

  /** Allocate one particle from the ring buffer. */
  private spawn(
    origin: THREE.Vector3,
    velocity: THREE.Vector3,
    kind: number,
    size: number,
    lifetime: number
  ): void {
    const index = this.cursor % MAX_PARTICLES;
    this.cursor += 1;

    this.positions[index * 3] = origin.x;
    this.positions[index * 3 + 1] = origin.y;
    this.positions[index * 3 + 2] = origin.z;
    this.velocities[index * 3] = velocity.x;
    this.velocities[index * 3 + 1] = velocity.y;
    this.velocities[index * 3 + 2] = velocity.z;
    this.ages[index] = 0;
    this.lifetimes[index] = lifetime;
    this.sizes[index] = size;
    this.kinds[index] = kind;
    this.seeds[index] = Math.random() * 100;
  }

  /** The impact itself: a fireball plus thrown debris. */
  burst(origin: THREE.Vector3, power: number, inherited?: THREE.Vector3): void {
    const scratch = new THREE.Vector3();
    const fireCount = Math.floor(THREE.MathUtils.lerp(40, 130, power));
    for (let i = 0; i < fireCount; i += 1) {
      const theta = Math.random() * Math.PI * 2;
      const speed = (10 + Math.random() * 55) * (0.5 + power);
      scratch.set(
        Math.cos(theta) * (0.4 + Math.random()) * speed * 0.5,
        Math.abs(Math.random()) * speed + 8,
        Math.sin(theta) * (0.4 + Math.random()) * speed * 0.5
      );
      if (inherited) scratch.addScaledVector(inherited, 0.25);
      this.spawn(origin, scratch, KIND_FIRE, (5 + Math.random() * 12) * (0.6 + power), 0.9 + Math.random() * 1.2);
    }

    const debrisCount = Math.floor(THREE.MathUtils.lerp(20, 60, power));
    for (let i = 0; i < debrisCount; i += 1) {
      const theta = Math.random() * Math.PI * 2;
      const speed = (20 + Math.random() * 90) * (0.5 + power);
      scratch.set(
        Math.cos(theta) * speed,
        Math.random() * speed * 0.9 + 10,
        Math.sin(theta) * speed
      );
      this.spawn(origin, scratch, KIND_DEBRIS, 1.5 + Math.random() * 3, 2 + Math.random() * 2.5);
    }
  }

  /** Start a sustained fire at `origin`. `intensity` is 0..1. */
  ignite(origin: THREE.Vector3, intensity: number): void {
    this.fireOrigin = origin.clone();
    this.fireIntensity = THREE.MathUtils.clamp(intensity, 0.2, 1);
  }

  /** Stop emitting; existing particles finish their life. */
  extinguish(): void {
    this.fireOrigin = null;
    this.fireIntensity = 0;
  }

  /** Smoke leans with the prevailing wind. */
  setWind(wind: THREE.Vector3): void {
    this.wind.copy(wind);
  }

  update(dt: number): void {
    this.emitSustained(dt);

    let anyAlive = false;
    for (let i = 0; i < MAX_PARTICLES; i += 1) {
      if (this.ages[i] >= this.lifetimes[i]) continue;
      anyAlive = true;
      this.ages[i] += dt;

      const kind = this.kinds[i];
      const base = i * 3;

      if (kind === KIND_SMOKE) {
        // Smoke is buoyant early, then neutral, and always pushed downwind.
        const buoyancy = 9 * (1 - this.ages[i] / this.lifetimes[i]);
        this.velocities[base + 1] += buoyancy * dt;
        this.velocities[base] += this.wind.x * 0.35 * dt;
        this.velocities[base + 2] += this.wind.z * 0.35 * dt;
        const drag = 1 - Math.min(1, 0.55 * dt);
        this.velocities[base] *= drag;
        this.velocities[base + 1] *= drag;
        this.velocities[base + 2] *= drag;
      } else if (kind === KIND_FIRE) {
        // Flame rises fast and is scrubbed quickly by drag.
        this.velocities[base + 1] += 16 * dt;
        const drag = 1 - Math.min(1, 2.6 * dt);
        this.velocities[base] *= drag;
        this.velocities[base + 1] *= drag;
        this.velocities[base + 2] *= drag;
      } else {
        // Debris is ballistic.
        this.velocities[base + 1] -= 9.81 * dt;
        const drag = 1 - Math.min(1, 0.5 * dt);
        this.velocities[base] *= drag;
        this.velocities[base + 2] *= drag;
      }

      this.positions[base] += this.velocities[base] * dt;
      this.positions[base + 1] += this.velocities[base + 1] * dt;
      this.positions[base + 2] += this.velocities[base + 2] * dt;
    }

    this.points.visible = anyAlive;
    if (!anyAlive) return;
    for (const name of ["position", "age", "lifetime", "size", "kind", "seed"]) {
      (this.geometry.getAttribute(name) as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  /** Keep a burning wreck fed with new flame and smoke. */
  private emitSustained(dt: number): void {
    if (!this.fireOrigin) return;

    // Emit at a steady rate independent of frame rate.
    const rate = 60 * this.fireIntensity;
    this.emitAccumulator += rate * dt;
    const count = Math.floor(this.emitAccumulator);
    this.emitAccumulator -= count;

    const scratch = new THREE.Vector3();
    const spread = 5 * this.fireIntensity;
    for (let i = 0; i < count; i += 1) {
      const jitterX = (Math.random() - 0.5) * spread;
      const jitterZ = (Math.random() - 0.5) * spread;
      scratch.set(this.fireOrigin.x + jitterX, this.fireOrigin.y + 1, this.fireOrigin.z + jitterZ);

      if (i % 3 === 0) {
        // Smoke: slower, larger, longer lived.
        this.spawn(
          scratch,
          new THREE.Vector3((Math.random() - 0.5) * 4, 6 + Math.random() * 5, (Math.random() - 0.5) * 4),
          KIND_SMOKE,
          10 + Math.random() * 14,
          5 + Math.random() * 5
        );
      } else {
        this.spawn(
          scratch,
          new THREE.Vector3((Math.random() - 0.5) * 6, 10 + Math.random() * 14, (Math.random() - 0.5) * 6),
          KIND_FIRE,
          5 + Math.random() * 9,
          0.55 + Math.random() * 0.7
        );
      }
    }
  }

  /** Clear everything immediately. */
  reset(): void {
    this.ages.fill(Number.MAX_VALUE);
    this.extinguish();
    this.points.visible = false;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
