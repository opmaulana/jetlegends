import * as THREE from "three";
import type { Aircraft } from "../aircraft/Aircraft";
import { rebaseRenderPosition } from "../game/FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";
import type { AeroEnvironmentSample } from "../aircraft/AeroEnvironmentSample";

/**
 * Continuous atmospheric trails: engine contrails, wingtip vortices and
 * high-G wing-root vapor.
 *
 * The previous system emitted a chain of instanced icosahedron "puffs", which
 * read on screen as a string of giant white spheres. Condensation is not a
 * sequence of balls — it is a continuous sheet of vapour left behind in the
 * air. So each emitter now owns a *ribbon*: a ring buffer of world-space nodes
 * dropped at fixed travelled-distance intervals and joined into one
 * camera-facing triangle strip. Near the source the strip is narrow and
 * coherent; downstream it widens, sheared by noise erosion in the fragment
 * shader, and finally dissolves.
 *
 * Three phenomena, three behaviours, one representation:
 *
 *  - CONTRAIL   engine-origin, only in air cold enough for exhaust vapour to
 *               freeze out (upper troposphere), long-lived, wide downstream.
 *  - VORTEX     wingtip-origin, driven by lift (G and alpha), thin strands
 *               with a short life.
 *  - VAPOR      wing-root pressure-field condensation under heavy load; forms
 *               and disappears in under a second.
 *
 * Once emitted, a node belongs to the atmosphere: it inherits a fraction of
 * the wind, drifts and diffuses where it was left, and does not follow the
 * aircraft. All buffers are allocated once at construction; a flight frame
 * only rewrites the fixed attribute arrays, so the cost is bounded and there
 * is nothing to grow or collect.
 */

export type TrailKind = "contrail" | "vortex" | "vapor";

/** Per-phenomenon tuning. Widths are in metres of a fighter-scale airframe. */
export interface TrailProfile {
  /** Ring capacity: the longest the ribbon can be, in nodes. */
  nodes: number;
  /** Metres of emitter travel between dropped nodes. */
  spacing: number;
  /** Seconds a node lives. */
  lifetime: number;
  /** Strip half-width at emission. */
  widthStart: number;
  /** Strip half-width reached late in life. */
  widthEnd: number;
  /** Peak opacity of a full-strength trail. */
  opacity: number;
}

export const TRAIL_PROFILES: Record<TrailKind, TrailProfile> = {
  // Twin engine trails start narrow, then widen into a diffuse wake. The long
  // lifetime is what lets two trails visually merge downstream: by the time
  // the widths overlap, erosion has already broken their edges up.
  contrail: { nodes: 96, spacing: 13, lifetime: 26, widthStart: 1.4, widthEnd: 15, opacity: 0.42 },
  // Tip vortices are thin strands that live a couple of seconds.
  vortex: { nodes: 48, spacing: 5, lifetime: 2.6, widthStart: 0.22, widthEnd: 1.1, opacity: 0.4 },
  // Wing-root vapor flashes into existence under load and is gone almost
  // immediately after the load relaxes.
  vapor: { nodes: 28, spacing: 4, lifetime: 0.75, widthStart: 1.1, widthEnd: 2.6, opacity: 0.5 }
};

/** Total node budget across every ribbon — the hard particle bound. */
export const MAX_TRAIL_NODES =
  TRAIL_PROFILES.contrail.nodes * 2
  + TRAIL_PROFILES.vortex.nodes * 2
  + TRAIL_PROFILES.vapor.nodes * 2;

/**
 * Opacity over a node's life. Vapour appears fast, holds, and dissolves over
 * the back part of its life — there is no hard edge at either end.
 */
export function trailOpacityAtAge(age: number, lifetime: number): number {
  const t = THREE.MathUtils.clamp(age / Math.max(0.001, lifetime), 0, 1);
  const appear = THREE.MathUtils.smoothstep(t, 0, 0.06);
  const dissolve = 1 - THREE.MathUtils.smoothstep(t, 0.45, 1);
  return appear * dissolve;
}

/**
 * Strip half-width over a node's life. Square-root growth: rapid initial
 * turbulent mixing, then slower diffusion — the reason a contrail looks like
 * a line near the aircraft and a smeared band far behind it.
 */
export function trailWidthAtAge(age: number, lifetime: number, profile: TrailProfile): number {
  const t = THREE.MathUtils.clamp(age / Math.max(0.001, lifetime), 0, 1);
  return profile.widthStart + (profile.widthEnd - profile.widthStart) * Math.sqrt(t);
}

/**
 * Contrail formation factor for the air the aircraft is flying through.
 * Exhaust vapour only freezes out when the ambient air is cold enough, which
 * in practice means the upper troposphere. Low-level soot is a different
 * phenomenon and belongs to `EngineSmoke`.
 */
export function contrailAirFactor(altitudeAGL: number): number {
  return THREE.MathUtils.smoothstep(altitudeAGL, 6_500, 9_000);
}

export function contrailThermodynamicFactor(environment: AeroEnvironmentSample): number {
  const cold = 1 - THREE.MathUtils.smoothstep(environment.temperatureKelvin, 215, 235);
  const iceHumidity = THREE.MathUtils.smoothstep(environment.relativeHumidity, 0.42, 0.88);
  return THREE.MathUtils.clamp(cold * iceHumidity, 0, 1);
}

interface TrailNode {
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  age: number;
  /** Zero-width, zero-alpha node inserted to break the strip across a gap. */
  gap: boolean;
  seed: number;
}

/**
 * One ribbon: a ring buffer of nodes plus the fixed-size strip geometry that
 * presents them. Billboarding happens in the vertex shader from the node
 * centre, its predecessor and `cameraPosition`, so the CPU never needs the
 * camera.
 */
class TrailRibbon {
  readonly mesh: THREE.Mesh;
  /** Oldest-first ring of nodes. */
  private readonly nodes: TrailNode[] = [];
  private head = 0;
  private count = 0;

  private readonly centers: Float32Array;
  private readonly prevs: Float32Array;
  private readonly sides: Float32Array;
  private readonly widths: Float32Array;
  private readonly alphas: Float32Array;
  private readonly lifeFractions: Float32Array;
  private readonly along: Float32Array;
  private readonly geometry: THREE.BufferGeometry;

  /** Emitter bookkeeping for distance-based emission. */
  readonly emitterLast = new THREE.Vector3();
  emitterInitialized = false;
  /** Travelled distance accumulated along the trail, for noise coordinates. */
  private travelled = 0;
  private serial = 1;
  /** True when the last update had no emission, so the next one opens a gap. */
  private broken = true;

  constructor(readonly profile: TrailProfile, material: THREE.ShaderMaterial) {
    const vertexCount = profile.nodes * 2;
    for (let index = 0; index < profile.nodes; index += 1) {
      this.nodes.push({
        position: new THREE.Vector3(),
        velocity: new THREE.Vector3(),
        age: 0,
        gap: false,
        seed: 0
      });
    }

    this.centers = new Float32Array(vertexCount * 3);
    this.prevs = new Float32Array(vertexCount * 3);
    this.sides = new Float32Array(vertexCount);
    this.widths = new Float32Array(vertexCount);
    this.alphas = new Float32Array(vertexCount);
    this.lifeFractions = new Float32Array(vertexCount);
    this.along = new Float32Array(vertexCount);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute("position", dynamicAttribute(this.centers, 3));
    this.geometry.setAttribute("aPrev", dynamicAttribute(this.prevs, 3));
    this.geometry.setAttribute("aSide", dynamicAttribute(this.sides, 1));
    this.geometry.setAttribute("aWidth", dynamicAttribute(this.widths, 1));
    this.geometry.setAttribute("aAlpha", dynamicAttribute(this.alphas, 1));
    this.geometry.setAttribute("aLife", dynamicAttribute(this.lifeFractions, 1));
    this.geometry.setAttribute("aAlong", dynamicAttribute(this.along, 1));

    const indices: number[] = [];
    for (let segment = 0; segment < profile.nodes - 1; segment += 1) {
      const a = segment * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    this.geometry.setIndex(indices);
    this.geometry.setDrawRange(0, 0);
    // The nodes live in render-local world space and drift; a tight bounding
    // volume would need recomputing every frame for a cheap effect.
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);

    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
  }

  get activeNodes(): number {
    return this.count;
  }

  reset(): void {
    this.head = 0;
    this.count = 0;
    this.emitterInitialized = false;
    this.travelled = 0;
    this.broken = true;
    this.geometry.setDrawRange(0, 0);
  }

  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    for (let index = 0; index < this.count; index += 1) {
      const node = this.nodes[(this.head + index) % this.profile.nodes];
      rebaseRenderPosition(node.position, oldOrigin, newOrigin, node.position);
    }
    if (this.emitterInitialized) {
      rebaseRenderPosition(this.emitterLast, oldOrigin, newOrigin, this.emitterLast);
    }
  }

  /**
   * Drop nodes for this frame's emitter travel.
   *
   * Emission is a function of distance flown, not of frames rendered: the
   * spacing residual is preserved between frames, so 30, 60 and 120 fps all
   * produce the same node density along the same flight path.
   */
  emit(anchor: THREE.Vector3, strength: number, inheritedWind: THREE.Vector3): void {
    if (!this.emitterInitialized) {
      this.emitterLast.copy(anchor);
      this.emitterInitialized = true;
      return;
    }
    if (strength <= 0.03) {
      // Not condensing: track the aircraft so a long stale segment is never
      // released when condensation resumes, and remember to open a gap.
      this.emitterLast.copy(anchor);
      this.broken = true;
      return;
    }

    scratchSegment.subVectors(anchor, this.emitterLast);
    const distance = scratchSegment.length();
    const available = Math.floor(distance / this.profile.spacing);
    if (available <= 0) return;

    // A hitch or teleport must not replay the whole gap as a dense burst.
    const count = Math.min(4, available);

    if (this.broken && this.count > 0) {
      // A zero-width bridge node so the strip does not draw a sheet across the
      // pause in condensation.
      this.pushNode(this.emitterLast, inheritedWind, true);
    }
    this.broken = false;

    for (let sample = 1; sample <= count; sample += 1) {
      scratchPoint
        .copy(this.emitterLast)
        .addScaledVector(scratchSegment, (this.profile.spacing * sample) / distance);
      this.pushNode(scratchPoint, inheritedWind, false);
    }
    if (available > count) {
      this.emitterLast.copy(anchor);
    } else {
      this.emitterLast.addScaledVector(
        scratchSegment,
        (this.profile.spacing * count) / distance
      );
    }
  }

  private pushNode(position: THREE.Vector3, inheritedWind: THREE.Vector3, gap: boolean): void {
    let node: TrailNode;
    if (this.count < this.profile.nodes) {
      node = this.nodes[(this.head + this.count) % this.profile.nodes];
      this.count += 1;
    } else {
      // Ring full: recycle the oldest.
      node = this.nodes[this.head];
      this.head = (this.head + 1) % this.profile.nodes;
    }
    const seed = this.serial * 0.61803398875;
    this.serial += 1;
    this.travelled += this.profile.spacing;
    node.position.copy(position);
    node.velocity.copy(inheritedWind);
    node.velocity.x += Math.sin(seed * 17.3) * 0.5;
    node.velocity.y += 0.25 + Math.sin(seed * 9.7) * 0.2;
    node.velocity.z += Math.cos(seed * 13.1) * 0.5;
    node.age = 0;
    node.gap = gap;
    node.seed = this.travelled;
  }

  /** Age, advect and rebuild the strip attributes. */
  advance(dt: number, wind: THREE.Vector3, strength: number): void {
    // Expire from the oldest end. Nodes are emitted in order, so the oldest is
    // always at the head of the ring.
    while (this.count > 0 && this.nodes[this.head].age >= this.profile.lifetime) {
      this.head = (this.head + 1) % this.profile.nodes;
      this.count -= 1;
    }

    scratchWind.copy(wind).multiplyScalar(0.55);
    for (let index = 0; index < this.count; index += 1) {
      const node = this.nodes[(this.head + index) % this.profile.nodes];
      node.age += dt;
      // Relax toward the ambient wind and wander gently — emitted vapour is
      // part of the atmosphere now, not part of the aircraft.
      const curl = node.seed * 0.11 + node.age * 1.4;
      node.velocity.x += (scratchWind.x - node.velocity.x) * dt * 0.35 + Math.sin(curl) * dt * 0.3;
      node.velocity.y += (scratchWind.y - node.velocity.y) * dt * 0.25 + Math.sin(curl * 0.6) * dt * 0.16;
      node.velocity.z += (scratchWind.z - node.velocity.z) * dt * 0.35 + Math.cos(curl * 0.8) * dt * 0.3;
      node.position.addScaledVector(node.velocity, dt);
    }

    this.writeAttributes(strength);
  }

  private writeAttributes(strength: number): void {
    const nodes = this.count;
    if (nodes < 2) {
      this.geometry.setDrawRange(0, 0);
      return;
    }

    for (let index = 0; index < nodes; index += 1) {
      const node = this.nodes[(this.head + index) % this.profile.nodes];
      const previous = this.nodes[(this.head + Math.max(0, index - 1)) % this.profile.nodes];
      const life = THREE.MathUtils.clamp(node.age / this.profile.lifetime, 0, 1);
      const width = node.gap ? 0 : trailWidthAtAge(node.age, this.profile.lifetime, this.profile);
      // The newest node rides the emitter at full strength; opacity along the
      // ribbon is purely a function of node age from there.
      const alpha = node.gap
        ? 0
        : this.profile.opacity * trailOpacityAtAge(node.age, this.profile.lifetime)
          * (index === nodes - 1 ? strength : 1);

      for (let side = 0; side < 2; side += 1) {
        const vertex = index * 2 + side;
        this.centers[vertex * 3] = node.position.x;
        this.centers[vertex * 3 + 1] = node.position.y;
        this.centers[vertex * 3 + 2] = node.position.z;
        this.prevs[vertex * 3] = previous.position.x;
        this.prevs[vertex * 3 + 1] = previous.position.y;
        this.prevs[vertex * 3 + 2] = previous.position.z;
        this.sides[vertex] = side === 0 ? -1 : 1;
        this.widths[vertex] = width;
        this.alphas[vertex] = alpha;
        this.lifeFractions[vertex] = life;
        this.along[vertex] = node.seed;
      }
    }

    for (const name of ["position", "aPrev", "aSide", "aWidth", "aAlpha", "aLife", "aAlong"]) {
      (this.geometry.getAttribute(name) as THREE.BufferAttribute).needsUpdate = true;
    }
    this.geometry.setDrawRange(0, (nodes - 1) * 6);
  }

  dispose(): void {
    this.geometry.dispose();
  }
}

function dynamicAttribute(array: Float32Array, itemSize: number): THREE.BufferAttribute {
  const attribute = new THREE.BufferAttribute(array, itemSize);
  attribute.setUsage(THREE.DynamicDrawUsage);
  return attribute;
}

const scratchSegment = new THREE.Vector3();
const scratchPoint = new THREE.Vector3();
const scratchWind = new THREE.Vector3();

/** Emitter definition: where on the airframe, and which phenomenon. */
interface EmitterSlot {
  readonly kind: TrailKind;
  readonly ribbon: TrailRibbon;
  readonly anchor: THREE.Vector3;
}

function createTrailMaterial(kind: TrailKind): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
    uniforms: {
      uColor: {
        value: kind === "contrail"
          ? new THREE.Color(0xe8eef2)
          : new THREE.Color(0xdfe8ec)
      }
    },
    vertexShader: /* glsl */ `
      attribute vec3 aPrev;
      attribute float aSide;
      attribute float aWidth;
      attribute float aAlpha;
      attribute float aLife;
      attribute float aAlong;
      varying float vAcross;
      varying float vAlpha;
      varying float vLife;
      varying float vAlong;

      void main() {
        vec3 tangent = position - aPrev;
        float tangentLength = length(tangent);
        // The oldest node has itself as predecessor; borrow any direction, the
        // segment is zero-length so the offset direction barely matters.
        vec3 dir = tangentLength > 0.001 ? tangent / tangentLength : vec3(0.0, 0.0, 1.0);
        vec3 toCamera = cameraPosition - position;
        vec3 sideDir = cross(dir, normalize(toCamera));
        float sideLength = length(sideDir);
        sideDir = sideLength > 0.001 ? sideDir / sideLength : vec3(0.0, 1.0, 0.0);

        vec3 displaced = position + sideDir * aWidth * aSide;
        vAcross = aSide;
        vAlpha = aAlpha;
        vLife = aLife;
        vAlong = aAlong;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying float vAcross;
      varying float vAlpha;
      varying float vLife;
      varying float vAlong;

      float hash21(vec2 p) {
        p = fract(p * vec2(0.1031, 0.1030));
        p += dot(p, p.yx + 33.33);
        return fract((p.x + p.y) * (p.x - p.y) + p.x);
      }

      // Two-octave value noise along the ribbon: coherent lumps near the
      // source, breaking into shreds as erosion strengthens with age.
      float trailNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
      }

      void main() {
        // Soft transverse profile — dense core, feathered edges.
        float across = 1.0 - abs(vAcross);
        float profile = smoothstep(0.0, 0.55, across);

        // Erosion grows with age: a young trail is a clean line, an old one is
        // shredded and diffuse.
        vec2 noiseCoord = vec2(vAlong * 0.055, vAcross * 1.7);
        float n = trailNoise(noiseCoord) * 0.65 + trailNoise(noiseCoord * 3.1) * 0.35;
        float erosion = mix(0.15, 0.75, vLife);
        float erode = smoothstep(erosion - 0.35, erosion + 0.25, n);

        float opacity = vAlpha * profile * erode;
        if (opacity < 0.006) discard;
        gl_FragColor = vec4(uColor, opacity);
      }
    `
  });
}

/**
 * Owns every atmospheric trail ribbon on the player aircraft.
 *
 * Public surface is unchanged from the old puff system — `group`, `update`,
 * `reset`, `rebase`, `dispose` — so the game loop integration is identical.
 */
export class ContrailSystem {
  readonly group = new THREE.Group();

  private readonly materials: Record<TrailKind, THREE.ShaderMaterial> = {
    contrail: createTrailMaterial("contrail"),
    vortex: createTrailMaterial("vortex"),
    vapor: createTrailMaterial("vapor")
  };
  private readonly slots: EmitterSlot[] = [];
  private readonly worldAnchor = new THREE.Vector3();
  private readonly inheritedWind = new THREE.Vector3();

  constructor() {
    const make = (kind: TrailKind): EmitterSlot => {
      const ribbon = new TrailRibbon(TRAIL_PROFILES[kind], this.materials[kind]);
      this.group.add(ribbon.mesh);
      return { kind, ribbon, anchor: new THREE.Vector3() };
    };
    // Two of each phenomenon: left/right wingtip, left/right engine, and the
    // two wing-root vapor sheets.
    this.slots.push(make("vortex"), make("vortex"), make("contrail"), make("contrail"));
    this.slots.push(make("vapor"), make("vapor"));
  }

  /** Live node count across every ribbon, for telemetry and tests. */
  get activeNodeCount(): number {
    return this.slots.reduce((sum, slot) => sum + slot.ribbon.activeNodes, 0);
  }

  reset(): void {
    for (const slot of this.slots) slot.ribbon.reset();
  }

  /** Preserve every trail and emitter history across a floating-origin rebase. */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    for (const slot of this.slots) slot.ribbon.rebase(oldOrigin, newOrigin);
  }

  update(
    dt: number,
    aircraft: Aircraft,
    altitudeAGL: number,
    wind = new THREE.Vector3(),
    environment?: AeroEnvironmentSample
  ): void {
    const state = aircraft.state;
    const span = aircraft.visualSpan;
    const gLoad = Math.abs(state.gForce);
    const alphaDeg = THREE.MathUtils.radToDeg(
      Math.abs((state as { alpha?: number }).alpha ?? 0)
    );

    // Wingtip vortices: lift-driven — sustained G or high angle of attack.
    const vortexStrength = state.landed
      ? 0
      : Math.max(
          THREE.MathUtils.clamp((gLoad - 1.35) / 2.8, 0, 1),
          THREE.MathUtils.clamp((alphaDeg - 9) / 9, 0, 1) * 0.85
        );
    // Engine contrails: throttle up, and air cold enough to freeze exhaust.
    const formation = environment
      ? contrailThermodynamicFactor(environment)
      : contrailAirFactor(altitudeAGL);
    const contrailStrength = state.landed
      ? 0
      : THREE.MathUtils.clamp((state.throttle - 0.18) / 0.82, 0, 1)
        * formation;
    // Wing-root vapor: heavy load or deep alpha, and it needs airflow to form.
    const vaporStrength = state.landed
      ? 0
      : Math.max(
          THREE.MathUtils.clamp((gLoad - 3.4) / 2.4, 0, 1),
          THREE.MathUtils.clamp((alphaDeg - 15) / 7, 0, 1)
        );

    // F-22 proportions: tips, the two rectangular nozzle exits, wing roots.
    this.slots[0].anchor.set(-span * 0.49, 0, -span * 0.08);
    this.slots[1].anchor.set(span * 0.49, 0, -span * 0.08);
    this.slots[2].anchor.set(-span * 0.055, -span * 0.02, -span * 0.455);
    this.slots[3].anchor.set(span * 0.055, -span * 0.02, -span * 0.455);
    this.slots[4].anchor.set(-span * 0.17, span * 0.012, -span * 0.1);
    this.slots[5].anchor.set(span * 0.17, span * 0.012, -span * 0.1);

    const strengths = [
      vortexStrength,
      vortexStrength,
      contrailStrength,
      contrailStrength,
      vaporStrength,
      vaporStrength
    ];

    // Emitted vapour keeps a fraction of the local wind straight away; the
    // node advection then relaxes it the rest of the way.
    this.inheritedWind.copy(wind).multiplyScalar(0.4);
    const step = Math.min(dt, 0.05);
    for (let index = 0; index < this.slots.length; index += 1) {
      const slot = this.slots[index];
      this.worldAnchor
        .copy(slot.anchor)
        .applyQuaternion(aircraft.orientation)
        .add(aircraft.position);
      slot.ribbon.emit(this.worldAnchor, strengths[index], this.inheritedWind);
      slot.ribbon.advance(step, wind, strengths[index]);
    }
  }

  dispose(): void {
    for (const slot of this.slots) slot.ribbon.dispose();
    for (const material of Object.values(this.materials)) material.dispose();
  }
}
