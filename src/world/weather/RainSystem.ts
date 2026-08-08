import * as THREE from "three";
import type { WeatherSample } from "./WeatherTypes";

const MAX_DROPS = 14000;
/** Half-size of the rain box that follows the camera. */
const BOX_XZ = 420;
const BOX_Y = 460;

export function rainAltitudeFactor(altitudeAGL: number): number {
  return THREE.MathUtils.clamp(1.0 - (altitudeAGL - 2500) / 2000, 0, 1);
}

/**
 * Rain as GPU-resident streaks.
 *
 * The whole simulation lives in the vertex shader: each drop has a fixed random
 * base position, and its height is `mod(base.y - time * speed, boxHeight)`. That
 * means falling rain costs zero CPU work per frame — the previous system looped
 * over every droplet on the CPU and rewrote a buffer attribute each tick, which
 * capped it at ~1500 drops. This comfortably runs 14k.
 *
 * Each drop is a two-vertex line stretched along its velocity vector (gravity
 * plus wind), so heavy weather visibly slants.
 */
export class RainSystem {
  readonly mesh: THREE.LineSegments;
  private readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;
  private time = 0;

  constructor() {
    // Two vertices per drop: `end` marks which one gets stretched.
    const positions = new Float32Array(MAX_DROPS * 2 * 3);
    const ends = new Float32Array(MAX_DROPS * 2);
    const speeds = new Float32Array(MAX_DROPS * 2);

    for (let i = 0; i < MAX_DROPS; i += 1) {
      const x = (Math.random() * 2 - 1) * BOX_XZ;
      const y = Math.random() * BOX_Y;
      const z = (Math.random() * 2 - 1) * BOX_XZ;
      const speed = 150 + Math.random() * 130;

      for (let v = 0; v < 2; v += 1) {
        const index = i * 2 + v;
        positions[index * 3] = x;
        positions[index * 3 + 1] = y;
        positions[index * 3 + 2] = z;
        ends[index] = v;
        speeds[index] = speed;
      }
    }

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    this.geometry.setAttribute("end", new THREE.BufferAttribute(ends, 1));
    this.geometry.setAttribute("dropSpeed", new THREE.BufferAttribute(speeds, 1));
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), BOX_XZ * 3);

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uCameraPos: { value: new THREE.Vector3() },
        uWind: { value: new THREE.Vector3() },
        uIntensity: { value: 0 },
        uColor: { value: new THREE.Color(0xc8e4ff) },
        uStreak: { value: 3.2 },
        uBoxY: { value: BOX_Y },
        uBoxXZ: { value: BOX_XZ }
      },
      vertexShader: /* glsl */ `
        attribute float end;
        attribute float dropSpeed;

        uniform float uTime;
        uniform vec3 uCameraPos;
        uniform vec3 uWind;
        uniform float uIntensity;
        uniform float uStreak;
        uniform float uBoxY;
        uniform float uBoxXZ;

        varying float vAlpha;

        void main() {
          vec3 pos = position;

          // Fall + wind drift, wrapped inside the box.
          float fall = uTime * dropSpeed;
          pos.y = mod(pos.y - fall, uBoxY);
          pos.xz += uWind.xz * uTime;
          pos.x = mod(pos.x + uBoxXZ, uBoxXZ * 2.0) - uBoxXZ;
          pos.z = mod(pos.z + uBoxXZ, uBoxXZ * 2.0) - uBoxXZ;

          // Centre the box on the camera and drop it slightly so we sit inside
          // the rain column rather than under it.
          vec3 world = pos + vec3(uCameraPos.x, uCameraPos.y - uBoxY * 0.5, uCameraPos.z);

          // Stretch the trailing vertex along the drop's velocity.
          vec3 velocity = normalize(vec3(uWind.x, -dropSpeed, uWind.z));
          world -= velocity * end * uStreak * (dropSpeed * 0.04);

          // Only render as many drops as the current intensity calls for.
          float rank = fract(sin(dropSpeed * 12.9898) * 43758.5453);
          vAlpha = step(rank, uIntensity) * uIntensity;

          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          if (vAlpha < 0.01) discard;
          gl_FragColor = vec4(uColor, vAlpha * 0.32);
        }
      `
    });

    this.mesh = new THREE.LineSegments(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.name = "rain";
  }

  update(
    dt: number,
    weather: WeatherSample,
    cameraPosition: THREE.Vector3,
    altitudeAGL: number
  ): void {
    this.time += dt;
    // Use canonical AGL, never render-local Y: after a floating-origin rebase
    // camera Y is near zero even in the stratosphere.
    const altitudeFactor = rainAltitudeFactor(altitudeAGL);
    const intensity = weather.rainIntensity * altitudeFactor;
    this.mesh.visible = intensity > 0.02;
    if (!this.mesh.visible) return;

    const uniforms = this.material.uniforms;
    uniforms.uTime.value = this.time;
    uniforms.uIntensity.value = intensity;
    (uniforms.uCameraPos.value as THREE.Vector3).copy(cameraPosition);
    (uniforms.uWind.value as THREE.Vector3).set(
      Math.cos(weather.windDirection) * weather.windSpeed,
      0,
      Math.sin(weather.windDirection) * weather.windSpeed
    );
    uniforms.uStreak.value = THREE.MathUtils.lerp(2.0, 4.5, intensity);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
