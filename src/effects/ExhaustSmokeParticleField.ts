import * as THREE from "three";
import { rebaseRenderPosition } from "../game/FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";

/**
 * Exhaust products as a GPU particle field.
 *
 * ## What this replaces, and why the old one could not be tuned into shape
 *
 * The previous renderer drew soot as ~128 `IcosahedronGeometry` instances in an
 * `InstancedMesh`, with every transform rebuilt on the CPU each frame. No amount
 * of softening, enlarging or fading fixes that, because the thing being drawn is
 * a *solid convex lump*: a lit 3D ball reads as a ball at every opacity, and a
 * row of them reads as a string of beads. The defect was the geometry, not the
 * parameters.
 *
 * Turbulent gas is not made of lumps. It is made of thin sheets and filaments
 * that stretch, roll up at the shear boundary, tear, and lose contrast into the
 * background. That is a *density field* problem, and the way to draw a density
 * field cheaply is many overlapping camera-facing soft quads whose density is
 * procedural — so no individual element has an outline to see.
 *
 * ## Where the work happens
 *
 * The CPU writes a particle's immutable birth state *once*, when it is emitted:
 * where it was born, how fast it was going, when, how long it lives, and a
 * handful of random seeds. After that the CPU never touches it again. The vertex
 * shader derives age, position, turbulence, scale, rotation and opacity from
 * `uTime` and those attributes, so a field of thousands costs one draw call and
 * no per-frame transform maths.
 *
 * Position is a closed-form solution rather than an integration, which is what
 * makes it possible to have no per-frame state at all. A particle released into
 * moving air obeys `dv/dt = -k(v - wind)`, and that integrates exactly:
 *
 * ```
 *   v(t) = wind + (v₀ − wind)·e^(−kt)
 *   x(t) = x₀ + wind·t + (v₀ − wind)·(1 − e^(−kt)) / k
 * ```
 *
 * so a puff leaves the nozzle at the speed the gas actually leaves it and then
 * asymptotically joins the air mass — which is what makes the aircraft fly out
 * from in front of its own wake instead of towing it.
 *
 * ## Multi-scale, in one field
 *
 * Every particle is assigned one of three scale classes at birth. Micro
 * particles are small, short-lived and turbulent; meso are the principal rolling
 * structures; macro are large, slow, faint downstream billows. They share a
 * geometry, a material and a draw call, so they overlap into one continuous
 * plume rather than reading as three systems stacked on each other.
 *
 * ## Two products, one technique
 *
 * `mode` switches the field between dark particulate soot and the clean hot
 * wake a healthy engine leaves — pale, barely-there disturbed air that carries
 * on downstream after the bright core fades. Same shader, same buffers,
 * different colour and opacity envelope, because they are the same *kind* of
 * phenomenon rendered at different densities. They are emphatically not the same
 * thing as the afterburner core, which remains `ExhaustPlume`'s job.
 */

/** Dark particulate, or the transparent hot-air wake of a clean engine. */
export type SmokeFieldMode = "soot" | "wake";

/**
 * The closed-form trajectory the vertex shader implements.
 *
 * ## Why this exists on the CPU at all
 *
 * Nothing in the render path calls it. Once particle motion moved to the GPU
 * there was no longer any way to assert that a puff falls behind the aircraft
 * rather than being towed by it — the property that matters most about exhaust,
 * and the one a headless test can no longer observe by reading a transform.
 *
 * So the solution is written once here, in the language the tests can run, and
 * the three lines inside `vertexShader` are the same equations. **If one
 * changes the other must.** That duplication is deliberate and is the price of
 * being able to test the flow at all; the alternative was to stop testing it.
 *
 * ```
 *   v(t) = wind + (v₀ − wind)·e^(−kt)
 *   x(t) = x₀ + wind·t + (v₀ − wind)·(1 − e^(−kt)) / k
 * ```
 */
export function particlePosition(
  spawn: THREE.Vector3,
  velocity: THREE.Vector3,
  wind: THREE.Vector3,
  drag: number,
  age: number,
  target = new THREE.Vector3()
): THREE.Vector3 {
  const k = Math.max(0.01, drag);
  const decay = (1 - Math.exp(-k * age)) / k;
  return target.set(
    spawn.x + wind.x * age + (velocity.x - wind.x) * decay,
    spawn.y + wind.y * age + (velocity.y - wind.y) * decay,
    spawn.z + wind.z * age + (velocity.z - wind.z) * decay
  );
}

export interface SmokeFieldOptions {
  mode?: SmokeFieldMode;
  /** Particle capacity. The field never allocates beyond this. */
  capacity?: number;
}

/**
 * Capacity per quality tier.
 *
 * Starting points, not measurements — the spec is explicit that real counts come
 * from profiling, and these are sized so that the *shape* of the plume is right
 * at each tier rather than so that a particular GPU hits a particular number.
 * `low` renders no soot at all and relies on the clean wake alone.
 */
export const SMOKE_FIELD_CAPACITY = {
  low: 0,
  medium: 640,
  high: 1_920,
  ultra: 3_840
} as const;

/**
 * Seconds after which `uTime` and every stored birth time are rebased.
 *
 * A shader clock that only ever counts up loses its fractional bits: by a few
 * hours a `float` cannot resolve a frame, and every particle in the field starts
 * quantising into steps. Subtracting a constant from the clock and from every
 * birth time is exactly invariant — the ages all come out identical — so this is
 * free to do and there is no reason to let the clock grow.
 */
const TIME_REBASE_SECONDS = 300;

/** Scale classes. Index into the shader's per-class constant arrays. */
const CLASS_MICRO = 0;
const CLASS_MESO = 1;
const CLASS_MACRO = 2;

/**
 * How the population is split between scales.
 *
 * Weighted toward the small end: turbulent detail is what sells the shear
 * boundary, and a plume made mostly of large billows reads as fog.
 */
function scaleClassFor(random: number): number {
  if (random < 0.56) return CLASS_MICRO;
  if (random < 0.88) return CLASS_MESO;
  return CLASS_MACRO;
}

const QUAD_POSITIONS = new Float32Array([
  -1, -1, 0, 1, -1, 0, 1, 1, 0,
  -1, -1, 0, 1, 1, 0, -1, 1, 0
]);
const QUAD_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]);

const vertexShader = /* glsl */ `
  precision highp float;

  // Immutable birth state, written once by the CPU when the particle is emitted.
  attribute vec4 aSeed;      // x,y,z random · w scale class
  attribute vec4 aSpawn;     // xyz birth position (render-local) · w birth time
  attribute vec4 aVelocity;  // xyz birth velocity · w lifetime
  attribute vec4 aParams;    // x size · y rotation · z spin · w birth density

  uniform float uTime;
  uniform vec3 uWind;
  uniform float uDrag;
  uniform float uTurbulence;
  uniform float uGrowth;
  uniform float uSizeScale;

  varying float vAlpha;
  varying float vAge;
  varying vec2 vUv;
  varying vec3 vSeed;
  varying float vClass;

  // Per-class character. Index 0 micro, 1 meso, 2 macro.
  const vec3 CLASS_SIZE       = vec3(0.55, 1.15, 2.6);
  const vec3 CLASS_LIFE       = vec3(0.55, 1.0, 1.7);
  const vec3 CLASS_ALPHA      = vec3(0.75, 1.0, 0.55);
  const vec3 CLASS_TURBULENCE = vec3(1.6, 1.0, 0.45);
  const vec3 CLASS_GROWTH     = vec3(1.5, 1.0, 0.7);

  float classPick(vec3 values, float index) {
    return index < 0.5 ? values.x : (index < 1.5 ? values.y : values.z);
  }

  /**
   * Temporally coherent curl-like turbulence.
   *
   * Deliberately a sum of seeded sinusoids evaluated at the particle's own
   * position and age rather than a per-frame random offset. Random jitter makes
   * a plume flicker; this makes it roll, because the field it samples is smooth
   * in space and in time, so neighbouring particles curl together the way gas
   * in a shear layer actually does.
   */
  vec3 turbulentOffset(vec3 p, float age, float phase) {
    vec3 q = p * 0.06 + phase;
    float t = age * 0.55;
    vec3 a = vec3(
      sin(q.y * 1.7 + t) - cos(q.z * 1.3 - t * 0.8),
      sin(q.z * 1.5 - t * 1.1) - cos(q.x * 1.9 + t * 0.7),
      sin(q.x * 1.3 + t * 0.9) - cos(q.y * 1.6 - t)
    );
    // Second octave, finer and faster, for the small-scale break-up.
    vec3 r = q * 2.7;
    vec3 b = vec3(
      sin(r.y * 1.4 - t * 1.7),
      sin(r.z * 1.6 + t * 1.4),
      sin(r.x * 1.5 - t * 1.9)
    );
    return a + b * 0.45;
  }

  void main() {
    float life = max(0.0001, aVelocity.w);
    float age = uTime - aSpawn.w;
    float t = age / life;
    float klass = aSeed.w;

    // Dead or unborn: collapse the quad to a point so it rasterises nothing.
    // Cheaper and more robust than trying to cull instances on the CPU.
    if (age < 0.0 || t >= 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vAlpha = 0.0;
      vUv = uv;
      vAge = 1.0;
      vSeed = aSeed.xyz;
      vClass = klass;
      return;
    }

    // Closed-form drag toward the surrounding air. See the class comment.
    float k = max(0.01, uDrag);
    vec3 drift = (aVelocity.xyz - uWind) * (1.0 - exp(-k * age)) / k;
    vec3 pos = aSpawn.xyz + uWind * age + drift;

    // Turbulence grows as the puff entrains air, so it is coherent when it
    // leaves the nozzle and progressively torn apart downstream.
    float turbulence = uTurbulence * classPick(CLASS_TURBULENCE, klass);
    float phase = aSeed.z * 24.0;
    pos += turbulentOffset(pos, age + phase, phase) * turbulence * pow(t, 0.75);

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);

    // Size: grows fast then slows, as a mixing plume does.
    float grow = 1.0 + uGrowth * classPick(CLASS_GROWTH, klass) * pow(t, 0.55);
    float size = aParams.x * uSizeScale * classPick(CLASS_SIZE, klass) * grow;

    // Stretch along the direction of travel while the particle still carries
    // its jet velocity, relaxing to round as it slows. This is what makes the
    // near field read as flow rather than as a cloud of dots.
    vec3 viewVelocity = (modelViewMatrix * vec4(aVelocity.xyz - uWind, 0.0)).xyz;
    float speed = length(viewVelocity.xy);
    float stretch = 1.0 + 2.2 * exp(-k * age) * smoothstep(2.0, 40.0, speed);

    float rot = aParams.y + aParams.z * age;
    float cosR = cos(rot);
    float sinR = sin(rot);
    vec2 corner = position.xy;
    // Anisotropic first, then rotate into the flow direction.
    vec2 flow = speed > 0.001 ? normalize(viewVelocity.xy) : vec2(0.0, 1.0);
    vec2 across = vec2(-flow.y, flow.x);
    vec2 spun = vec2(corner.x * cosR - corner.y * sinR, corner.x * sinR + corner.y * cosR);
    vec2 offset = across * spun.x + flow * spun.y * stretch;

    mv.xy += offset * size;
    gl_Position = projectionMatrix * mv;

    // Fade in quickly at the nozzle, then dissolve over most of the life.
    float fadeIn = smoothstep(0.0, 0.05, t);
    float fadeOut = 1.0 - smoothstep(0.25, 1.0, t);
    // Birth density carries the emission rate into opacity. Without it a
    // near-silent engine still draws its occasional particle at full
    // strength — a lone dark puff drifting behind a clean F-22 every few
    // seconds, which is the original defect at a lower duty cycle.
    vAlpha = fadeIn * fadeOut * classPick(CLASS_ALPHA, klass) * aParams.w;
    vAge = t;
    vUv = uv;
    vSeed = aSeed.xyz;
    vClass = klass;
  }
`;

const fragmentShader = /* glsl */ `
  precision highp float;

  uniform vec3 uDenseColor;
  uniform vec3 uDiluteColor;
  uniform vec3 uSkyColor;
  uniform vec3 uSunColor;
  uniform float uOpacity;
  uniform float uErosion;

  varying float vAlpha;
  varying float vAge;
  varying vec2 vUv;
  varying vec3 vSeed;
  varying float vClass;

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  float fbm(vec2 p) {
    float sum = 0.0;
    float amplitude = 0.5;
    for (int octave = 0; octave < 3; octave += 1) {
      sum += valueNoise(p) * amplitude;
      p *= 2.13;
      amplitude *= 0.5;
    }
    return sum;
  }

  void main() {
    if (vAlpha <= 0.0) discard;

    vec2 centred = vUv * 2.0 - 1.0;
    float radius = length(centred);
    // A soft spherical density profile rather than a disc, so an individual
    // element has no rim to see even where it overlaps nothing.
    float core = smoothstep(1.0, 0.05, radius);
    if (core <= 0.0) discard;

    // Procedural erosion, seeded per particle so no two are the same shape.
    // This is what stops the field reading as repeated identical puffs — the
    // single most recognisable failure of a sprite-based smoke system.
    vec2 noiseUv = vUv * 2.6 + vSeed.xy * 37.0;
    float detail = fbm(noiseUv);
    // Older particles are eroded harder: coherent at birth, torn into wisps
    // downstream.
    float erosion = mix(1.0, detail * 1.75, uErosion * smoothstep(0.05, 0.85, vAge));
    float density = core * clamp(erosion, 0.0, 1.6);

    // Internal structure, so the interior is not a flat wash.
    density *= 0.72 + 0.45 * fbm(noiseUv * 1.9 + vAge * 0.6);

    float alpha = density * vAlpha * uOpacity;
    if (alpha < 0.004) discard;

    // Colour: dense fresh particulate is a dark neutral; as it dilutes it
    // lightens and takes the surrounding light; far downstream it loses contrast
    // into the sky rather than staying a black smear in daylight.
    vec3 colour = mix(uDenseColor, uDiluteColor, smoothstep(0.0, 0.45, vAge));
    // Self-shadowing stand-in: the thin edge of a puff is lit, the middle is not.
    float translucency = 1.0 - core * 0.75;
    colour += uSunColor * translucency * 0.35;
    colour = mix(colour, uSkyColor, smoothstep(0.3, 1.0, vAge) * 0.75);

    gl_FragColor = vec4(colour, alpha);
  }
`;

/** Per-mode appearance. The two products differ in envelope, not in technique. */
const MODE_DEFAULTS = {
  soot: {
    denseColor: 0x24242a,
    diluteColor: 0x6c6f78,
    opacity: 1,
    erosion: 1,
    drag: 1.5,
    turbulence: 2.4,
    growth: 5,
    sizeScale: 1
  },
  wake: {
    // Pale, cool and very nearly transparent: disturbed hot atmosphere, not
    // particulate. It must never read as smoke on a clean engine.
    denseColor: 0xb9c4d2,
    diluteColor: 0xd7dee8,
    opacity: 0.1,
    erosion: 1.25,
    drag: 2.1,
    turbulence: 3.4,
    growth: 7,
    sizeScale: 1.25
  }
} as const;

export class ExhaustSmokeParticleField {
  readonly group = new THREE.Group();
  readonly mode: SmokeFieldMode;

  private readonly capacity: number;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly mesh: THREE.Mesh;

  private readonly seed: THREE.InstancedBufferAttribute;
  private readonly spawn: THREE.InstancedBufferAttribute;
  private readonly velocity: THREE.InstancedBufferAttribute;
  private readonly params: THREE.InstancedBufferAttribute;

  /** Mirror of birth time and lifetime, so `activeCount` needs no readback. */
  private readonly birth: Float32Array;
  private readonly lifetime: Float32Array;

  private next = 0;
  private serial = 1;
  private carry = 0;
  private time = 0;
  private live = 0;
  private readonly scratch = new THREE.Vector3();

  constructor(options: SmokeFieldOptions = {}) {
    this.mode = options.mode ?? "soot";
    this.capacity = Math.max(0, options.capacity ?? SMOKE_FIELD_CAPACITY.high);
    const defaults = MODE_DEFAULTS[this.mode];

    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute("position", new THREE.BufferAttribute(QUAD_POSITIONS, 3));
    this.geometry.setAttribute("uv", new THREE.BufferAttribute(QUAD_UVS, 2));
    this.geometry.instanceCount = this.capacity;

    const count = Math.max(1, this.capacity);
    this.seed = instanced(count, 4);
    this.spawn = instanced(count, 4);
    this.velocity = instanced(count, 4);
    this.params = instanced(count, 4);
    this.geometry.setAttribute("aSeed", this.seed);
    this.geometry.setAttribute("aSpawn", this.spawn);
    this.geometry.setAttribute("aVelocity", this.velocity);
    this.geometry.setAttribute("aParams", this.params);

    this.birth = new Float32Array(count);
    this.lifetime = new Float32Array(count);

    this.material = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      transparent: true,
      // Depth-tested so smoke is occluded by the airframe and the terrain it
      // passes behind, but not depth-writing, so overlapping particles blend
      // through each other instead of the nearest one punching a hole in the
      // rest of the plume.
      depthTest: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uWind: { value: new THREE.Vector3() },
        uDrag: { value: defaults.drag },
        uTurbulence: { value: defaults.turbulence },
        uGrowth: { value: defaults.growth },
        uSizeScale: { value: defaults.sizeScale },
        uDenseColor: { value: new THREE.Color(defaults.denseColor) },
        uDiluteColor: { value: new THREE.Color(defaults.diluteColor) },
        uSkyColor: { value: new THREE.Color(0x9fb4cc) },
        uSunColor: { value: new THREE.Color(0x000000) },
        uOpacity: { value: defaults.opacity },
        uErosion: { value: defaults.erosion }
      }
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    // Positions are computed in the shader, so the CPU-side bounds are
    // meaningless and frustum culling would remove the plume at random.
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.group.add(this.mesh);
    this.reset();
  }

  /** Live particles, for telemetry and the pool-bound test. */
  get activeCount(): number {
    return this.live;
  }

  get particleCapacity(): number {
    return this.capacity;
  }

  /** Drag coefficient the shader is integrating with. See `particlePosition`. */
  get drag(): number {
    return this.material.uniforms.uDrag.value as number;
  }

  /** Birth state of one slot, for telemetry and tests. */
  readParticle(index: number): {
    spawn: THREE.Vector3;
    velocity: THREE.Vector3;
    birth: number;
    lifetime: number;
    scaleClass: number;
    density: number;
  } {
    const base = index * 4;
    return {
      spawn: new THREE.Vector3(
        this.spawn.array[base],
        this.spawn.array[base + 1],
        this.spawn.array[base + 2]
      ),
      velocity: new THREE.Vector3(
        this.velocity.array[base],
        this.velocity.array[base + 1],
        this.velocity.array[base + 2]
      ),
      birth: this.birth[index],
      lifetime: this.lifetime[index],
      scaleClass: this.seed.array[base + 3],
      density: this.params.array[base + 3]
    };
  }

  /** Seconds on the field clock, for tests that need to age a particle. */
  get clock(): number {
    return this.time;
  }

  /**
   * Light the field from the current atmosphere.
   *
   * Smoke is not a colour, it is a medium: the same particulate is near-black
   * against a bright sky and warm grey lit from behind at sunset. Hard-coding
   * one hex is why the old renderer looked like a decal in every condition.
   */
  setLighting(sunColor: THREE.Color, skyColor: THREE.Color, sunIntensity: number): void {
    this.material.uniforms.uSunColor.value
      .copy(sunColor)
      .multiplyScalar(THREE.MathUtils.clamp(sunIntensity, 0, 1));
    this.material.uniforms.uSkyColor.value.copy(skyColor);
  }

  /** Scale the whole field's opacity, for projected-size and distance LOD. */
  setOpacityScale(scale: number): void {
    const base = MODE_DEFAULTS[this.mode].opacity;
    this.material.uniforms.uOpacity.value = base * THREE.MathUtils.clamp(scale, 0, 1);
  }

  reset(): void {
    this.next = 0;
    this.carry = 0;
    this.live = 0;
    this.time = 0;
    this.birth.fill(-1e9);
    this.lifetime.fill(1);
    (this.spawn.array as Float32Array).fill(0);
    (this.velocity.array as Float32Array).fill(0);
    this.material.uniforms.uTime.value = 0;
    this.markDirty();
  }

  /**
   * Carry every live particle into a new floating-origin frame.
   *
   * Only the birth position needs moving: the trajectory is a closed-form
   * function of it, so shifting the origin shifts the whole path exactly.
   */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    const array = this.spawn.array as Float32Array;
    for (let index = 0; index < this.capacity; index += 1) {
      if (!this.isLive(index)) continue;
      const base = index * 4;
      this.scratch.set(array[base], array[base + 1], array[base + 2]);
      rebaseRenderPosition(this.scratch, oldOrigin, newOrigin, this.scratch);
      array[base] = this.scratch.x;
      array[base + 1] = this.scratch.y;
      array[base + 2] = this.scratch.z;
    }
    this.spawn.needsUpdate = true;
  }

  /**
   * Release particles for one frame.
   *
   * @param rate 0..1 emission strength; for soot this is `sootEmission`.
   * @param nozzles World-space nozzle positions.
   * @param exhaustDirection Unit vector the jet points along, world space.
   * @param aircraftVelocity World velocity of the aircraft, m/s.
   * @param jetSpeed Exhaust velocity relative to the aircraft, m/s.
   * @param scale Nozzle scale, metres.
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
    if (this.capacity === 0 || rate <= 0.004 || nozzles.length === 0 || dt <= 0) {
      this.carry = 0;
      return;
    }
    // Time-based with a carried remainder, so plume density does not depend on
    // frame rate. Strictly proportional to rate with no floor — a clean engine
    // emits approximately nothing, and that has to include the count.
    const perSecond = rate * this.emissionDensity();
    this.carry += perSecond * dt;
    const count = Math.min(48, Math.floor(this.carry));
    this.carry -= count;

    for (let index = 0; index < count; index += 1) {
      this.spawnOne(
        nozzles[index % nozzles.length],
        exhaustDirection,
        aircraftVelocity,
        jetSpeed,
        rate,
        scale
      );
    }
    if (count > 0) this.markDirty();
  }

  /**
   * Advance the field clock and the wind it advects into.
   *
   * This is the entire per-frame CPU cost: two uniforms and a liveness count.
   * No particle transform is touched.
   */
  update(dt: number, wind: THREE.Vector3): void {
    this.time += Math.max(0, dt);
    if (this.time > TIME_REBASE_SECONDS) this.rebaseTime();
    this.material.uniforms.uTime.value = this.time;
    this.material.uniforms.uWind.value.copy(wind);

    let live = 0;
    for (let index = 0; index < this.capacity; index += 1) {
      if (this.isLive(index)) live += 1;
    }
    this.live = live;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }

  /** Particles per second at full rate. Larger fields carry denser plumes. */
  private emissionDensity(): number {
    const density = this.mode === "wake" ? 120 : 90;
    return density * (this.capacity / SMOKE_FIELD_CAPACITY.high);
  }

  private isLive(index: number): boolean {
    const age = this.time - this.birth[index];
    return age >= 0 && age < this.lifetime[index];
  }

  /**
   * Slide the clock back so a `float` keeps resolving frames.
   *
   * Exactly invariant: every age is a difference, and subtracting the same
   * constant from the clock and from every birth time leaves all of them
   * unchanged.
   */
  private rebaseTime(): void {
    const array = this.spawn.array as Float32Array;
    for (let index = 0; index < this.capacity; index += 1) {
      this.birth[index] -= TIME_REBASE_SECONDS;
      array[index * 4 + 3] -= TIME_REBASE_SECONDS;
    }
    this.time -= TIME_REBASE_SECONDS;
    this.spawn.needsUpdate = true;
  }

  private spawnOne(
    nozzle: THREE.Vector3,
    exhaustDirection: THREE.Vector3,
    aircraftVelocity: THREE.Vector3,
    jetSpeed: number,
    rate: number,
    scale: number
  ): void {
    const index = this.next;
    this.next = (this.next + 1) % this.capacity;

    // Golden-ratio walk: decorrelated seeds without a PRNG, and deterministic,
    // so a given frame sequence always produces the same plume.
    const s = this.serial * 0.61803398875;
    this.serial += 1;
    const r0 = fract(s);
    const r1 = fract(s * 1.7211);
    const r2 = fract(s * 2.3319);
    const r3 = fract(s * 3.1731);
    const klass = scaleClassFor(r3);

    const base = index * 4;

    this.seed.array[base] = r0;
    this.seed.array[base + 1] = r1;
    this.seed.array[base + 2] = r2;
    this.seed.array[base + 3] = klass;

    // Born across the nozzle exit rather than at a point, so the plume starts
    // with a width instead of as a single expanding sphere.
    const spread = scale * 0.35;
    const angle = r0 * Math.PI * 2;
    const radial = Math.sqrt(r1) * spread;
    this.spawn.array[base] = nozzle.x + Math.cos(angle) * radial;
    this.spawn.array[base + 1] = nozzle.y + Math.sin(angle) * radial;
    this.spawn.array[base + 2] = nozzle.z + (r2 - 0.5) * spread;
    this.spawn.array[base + 3] = this.time;

    // Aircraft velocity plus the jet's, plus a turbulent component. From this
    // moment the particle belongs to the atmosphere, not to the aircraft.
    const scatter = 1.4 + rate * 2.2;
    this.velocity.array[base] =
      aircraftVelocity.x + exhaustDirection.x * jetSpeed + (r0 - 0.5) * scatter;
    this.velocity.array[base + 1] =
      aircraftVelocity.y + exhaustDirection.y * jetSpeed + (r1 - 0.5) * scatter;
    this.velocity.array[base + 2] =
      aircraftVelocity.z + exhaustDirection.z * jetSpeed + (r2 - 0.5) * scatter;

    const lifeBase = this.mode === "wake" ? 1.5 : 2.4;
    const life = (lifeBase + r1 * 1.6) * CLASS_LIFE_CPU[klass];
    this.velocity.array[base + 3] = life;

    this.params.array[base] = scale * (0.34 + r2 * 0.3);
    this.params.array[base + 1] = r0 * Math.PI * 2;
    this.params.array[base + 2] = (r1 - 0.5) * 1.5;
    // Proportional to emission rate, no floor — see the shader's vAlpha.
    this.params.array[base + 3] = THREE.MathUtils.clamp(
      this.mode === "wake" ? 0.35 + rate * 0.65 : rate * 0.95,
      0,
      1
    );

    this.birth[index] = this.time;
    this.lifetime[index] = life;
  }

  private markDirty(): void {
    this.seed.needsUpdate = true;
    this.spawn.needsUpdate = true;
    this.velocity.needsUpdate = true;
    this.params.needsUpdate = true;
  }
}

/** Must match `CLASS_LIFE` in the vertex shader. */
const CLASS_LIFE_CPU = [0.55, 1.0, 1.7];

function instanced(count: number, itemSize: number): THREE.InstancedBufferAttribute {
  const attribute = new THREE.InstancedBufferAttribute(
    new Float32Array(count * itemSize),
    itemSize
  );
  attribute.setUsage(THREE.DynamicDrawUsage);
  return attribute;
}

function fract(value: number): number {
  return value - Math.floor(value);
}
