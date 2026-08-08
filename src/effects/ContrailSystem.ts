import * as THREE from "three";
import type { Aircraft } from "../aircraft/Aircraft";
import { rebaseRenderPosition } from "../game/FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";

/** Points retained per trail. At ~60fps this is a few seconds of ribbon. */
const TRAIL_POINTS = 90;
/** Minimum distance between samples, so a parked aircraft doesn't emit. */
const MIN_SEGMENT = 3;

interface Trail {
  /** Ring buffer of world-space positions, newest last. */
  points: THREE.Vector3[];
  count: number;
  /** Local-space emitter position on the airframe. */
  anchor: THREE.Vector3;
  /** 0..1 current emission strength. */
  strength: number;
}

/**
 * Wingtip vortices and engine contrails, drawn as tapering ribbons.
 *
 * Each trail is a strip of quads built from a trailing point history. Width and
 * opacity fall off along the ribbon's age, so the trail dissolves behind the
 * aircraft rather than ending in a hard edge.
 *
 * Emission is tied to how hard the aircraft is working: wingtip vortices appear
 * under G load (which is when real ones condense), and engine trails appear
 * with throttle and altitude.
 */
export class ContrailSystem {
  readonly group = new THREE.Group();

  private readonly trails: Trail[] = [];
  private readonly geometry: THREE.BufferGeometry;
  private readonly positions: Float32Array;
  private readonly alphas: Float32Array;
  private readonly material: THREE.ShaderMaterial;
  private readonly worldAnchor = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private readonly segment = new THREE.Vector3();

  constructor() {
    this.trails = [
      { points: [], count: 0, anchor: new THREE.Vector3(-1, 0, 0), strength: 0 },
      { points: [], count: 0, anchor: new THREE.Vector3(1, 0, 0), strength: 0 },
      { points: [], count: 0, anchor: new THREE.Vector3(0, 0, -1), strength: 0 }
    ];
    for (const trail of this.trails) {
      for (let i = 0; i < TRAIL_POINTS; i += 1) trail.points.push(new THREE.Vector3());
    }

    // Two vertices per point, per trail.
    const vertexCount = this.trails.length * TRAIL_POINTS * 2;
    this.positions = new Float32Array(vertexCount * 3);
    this.alphas = new Float32Array(vertexCount);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3));
    this.geometry.setAttribute("alpha", new THREE.BufferAttribute(this.alphas, 1));
    this.geometry.setIndex(this.buildIndices());
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      uniforms: { uColor: { value: new THREE.Color(0xffffff) } },
      vertexShader: /* glsl */ `
        attribute float alpha;
        varying float vAlpha;
        void main() {
          vAlpha = alpha;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          if (vAlpha < 0.002) discard;
          gl_FragColor = vec4(uColor, vAlpha);
        }
      `
    });

    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    this.group.add(mesh);
  }

  /** Clear all history — call when the aircraft teleports. */
  reset(): void {
    for (const trail of this.trails) {
      trail.count = 0;
      trail.strength = 0;
    }
    this.alphas.fill(0);
    (this.geometry.getAttribute("alpha") as THREE.BufferAttribute).needsUpdate = true;
  }

  /** Preserve trail history across a floating-origin move. */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    for (const trail of this.trails) {
      for (let index = 0; index < trail.count; index += 1) {
        const point = trail.points[index];
        rebaseRenderPosition(point, oldOrigin, newOrigin, point);
      }
    }
  }

  update(dt: number, aircraft: Aircraft, altitudeAGL: number): void {
    const state = aircraft.state;
    const scale = aircraft.spec.scale;
    const span = 30 * scale;

    // Wingtip vortices condense under load; engine trail follows throttle and
    // thins out in dense low air.
    const gLoad = Math.abs(state.gForce);
    const vortex = THREE.MathUtils.clamp((gLoad - 2.2) / 4, 0, 1) * (state.landed ? 0 : 1);
    // Render-local Y returns near zero after each origin rebase. AGL remains
    // physically continuous, so trail emission no longer blinks out mid-climb.
    const altitudeFactor = THREE.MathUtils.clamp((altitudeAGL - 400) / 1800, 0, 1);
    const engine = state.landed ? 0 : state.throttle * altitudeFactor * (state.boost ? 1 : 0.7);

    this.trails[0].anchor.set(-span, 0, -4 * scale);
    this.trails[1].anchor.set(span, 0, -4 * scale);
    this.trails[2].anchor.set(0, 0, -32 * scale);
    this.trails[0].strength = vortex;
    this.trails[1].strength = vortex;
    this.trails[2].strength = engine;

    for (const trail of this.trails) {
      this.advanceTrail(trail, aircraft, dt);
    }
    this.rebuildGeometry(span * 0.16);
  }

  private advanceTrail(trail: Trail, aircraft: Aircraft, dt: number): void {
    void dt;
    this.worldAnchor.copy(trail.anchor).applyQuaternion(aircraft.orientation).add(aircraft.position);

    if (trail.count === 0) {
      trail.points[0].copy(this.worldAnchor);
      trail.count = 1;
      return;
    }

    const newest = trail.points[trail.count - 1];
    if (newest.distanceTo(this.worldAnchor) < MIN_SEGMENT) {
      // Not far enough to add a point — just slide the newest one along so the
      // ribbon stays attached to the wingtip.
      newest.copy(this.worldAnchor);
      return;
    }

    if (trail.count < TRAIL_POINTS) {
      trail.points[trail.count].copy(this.worldAnchor);
      trail.count += 1;
      return;
    }

    // Full: shift the history back by one and append.
    const oldest = trail.points.shift()!;
    oldest.copy(this.worldAnchor);
    trail.points.push(oldest);
  }

  private rebuildGeometry(width: number): void {
    let vertex = 0;

    for (const trail of this.trails) {
      for (let i = 0; i < TRAIL_POINTS; i += 1) {
        const base = vertex * 3;

        if (i >= trail.count || trail.count < 2) {
          // Unused rungs collapse onto the newest real point rather than being
          // parked far away. The index buffer still stitches them to their
          // neighbours, so a distant parking spot would stretch a giant
          // gradient sheet across the sky; coinciding vertices give zero-area
          // triangles that rasterise to nothing.
          const anchor = trail.count > 0 ? trail.points[trail.count - 1] : this.worldAnchor;
          for (let v = 0; v < 2; v += 1) {
            this.positions[base + v * 3] = anchor.x;
            this.positions[base + v * 3 + 1] = anchor.y;
            this.positions[base + v * 3 + 2] = anchor.z;
            this.alphas[vertex + v] = 0;
          }
          vertex += 2;
          continue;
        }

        const point = trail.points[i];
        const next = trail.points[Math.min(i + 1, trail.count - 1)];
        const previous = trail.points[Math.max(i - 1, 0)];
        this.segment.subVectors(next, previous);
        if (this.segment.lengthSq() < 1e-6) this.segment.set(0, 0, 1);

        // Ribbon lies flat: offset perpendicular to the segment, around world up.
        this.side.set(0, 1, 0).cross(this.segment).normalize().multiplyScalar(width);

        // Age fade: index 0 is the oldest point, so it is the faintest.
        const age = i / Math.max(1, trail.count - 1);
        const taper = Math.sin(age * Math.PI * 0.5);
        const alpha = trail.strength * age * age * 0.55;

        this.positions[base] = point.x - this.side.x * taper;
        this.positions[base + 1] = point.y - this.side.y * taper;
        this.positions[base + 2] = point.z - this.side.z * taper;
        this.positions[base + 3] = point.x + this.side.x * taper;
        this.positions[base + 4] = point.y + this.side.y * taper;
        this.positions[base + 5] = point.z + this.side.z * taper;
        this.alphas[vertex] = alpha;
        this.alphas[vertex + 1] = alpha;
        vertex += 2;
      }
    }

    (this.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
    (this.geometry.getAttribute("alpha") as THREE.BufferAttribute).needsUpdate = true;
  }

  /** Two triangles per rung, per trail. Static for the lifetime of the system. */
  private buildIndices(): number[] {
    const indices: number[] = [];
    for (let trail = 0; trail < 3; trail += 1) {
      const offset = trail * TRAIL_POINTS * 2;
      for (let i = 0; i < TRAIL_POINTS - 1; i += 1) {
        const a = offset + i * 2;
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    return indices;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
