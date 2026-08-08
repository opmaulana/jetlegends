import * as THREE from "three";
import { ImprovedNoise } from "three/examples/jsm/math/ImprovedNoise.js";
import type { QualityPreset } from "../../game/store";
import type { WeatherSample } from "./WeatherTypes";

const CLOUD_COUNT = 28;
const FIELD_RADIUS = 16_000;
const BASE_AGL = 1_500;
const NOISE_SIZE = 64;

const WHITE = new THREE.Color(0xffffff);
const FAIR_SHADOW = new THREE.Color(0xb8c9dc);
const STORM_SHADOW = new THREE.Color(0x303746);

interface CloudVolume {
  mesh: THREE.Mesh<THREE.BoxGeometry, THREE.RawShaderMaterial>;
  material: THREE.RawShaderMaterial;
  offset: THREE.Vector3;
  inverseRotation: THREE.Quaternion;
  rank: number;
}

const QUALITY: Record<QualityPreset, { count: number; steps: number }> = {
  low: { count: 8, steps: 18 },
  medium: { count: 12, steps: 26 },
  high: { count: 18, steps: 32 },
  ultra: { count: 24, steps: 44 }
};

export function cloudBaseRenderY(terrainElevationMSL: number, originAltitudeMSL: number): number {
  return terrainElevationMSL + BASE_AGL - originAltitudeMSL;
}

/** Deterministic PRNG so the same weather field is built on every launch. */
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Build the same kind of 3D density field used by Three.js' volume-cloud
 * example. The envelope reaches zero on every face, so a raymarched box has no
 * visible rectangular edge; layered Perlin noise supplies the cauliflower
 * billows and internal holes.
 */
function buildDensityTexture(): THREE.Data3DTexture {
  const data = new Uint8Array(NOISE_SIZE ** 3);
  const noise = new ImprovedNoise();
  let index = 0;

  for (let z = 0; z < NOISE_SIZE; z += 1) {
    for (let y = 0; y < NOISE_SIZE; y += 1) {
      for (let x = 0; x < NOISE_SIZE; x += 1) {
        const nx = (x + 0.5) / NOISE_SIZE - 0.5;
        const ny = (y + 0.5) / NOISE_SIZE - 0.5;
        const nz = (z + 0.5) / NOISE_SIZE - 0.5;
        // A broad, slightly bottom-heavy cumulus envelope.
        const radial = Math.hypot(nx * 1.05, ny * 1.35, nz * 1.05);
        const envelope = Math.max(0, 1 - radial * 2);
        const base = noise.noise(x * 0.055, y * 0.072, z * 0.055);
        const detail = noise.noise(x * 0.13 + 17, y * 0.16 + 9, z * 0.13 - 11);
        const fine = noise.noise(x * 0.29 - 5, y * 0.31 + 23, z * 0.29 + 7);
        const billow = THREE.MathUtils.clamp(0.58 + base * 0.3 + detail * 0.16 + fine * 0.07, 0, 1);
        const verticalBuild = THREE.MathUtils.smoothstep(ny, -0.5, -0.28)
          * (1 - THREE.MathUtils.smoothstep(ny, 0.24, 0.5));
        data[index] = Math.round(255 * billow * envelope * envelope * verticalBuild);
        index += 1;
      }
    }
  }

  const texture = new THREE.Data3DTexture(data, NOISE_SIZE, NOISE_SIZE, NOISE_SIZE);
  texture.format = THREE.RedFormat;
  texture.type = THREE.UnsignedByteType;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.wrapR = THREE.ClampToEdgeWrapping;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return texture;
}

const vertexShader = /* glsl */ `
  precision highp float;

  in vec3 position;
  uniform mat4 modelMatrix;
  uniform mat4 modelViewMatrix;
  uniform mat4 projectionMatrix;
  uniform vec3 uCameraPosition;

  out vec3 vOrigin;
  out vec3 vDirection;
  out float vFogDepth;

  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vOrigin = vec3(inverse(modelMatrix) * vec4(uCameraPosition, 1.0));
    vDirection = position - vOrigin;
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const fragmentShader = /* glsl */ `
  precision highp float;
  precision highp sampler3D;

  in vec3 vOrigin;
  in vec3 vDirection;
  in float vFogDepth;

  uniform sampler3D uDensityMap;
  uniform vec3 uSunDirection;
  uniform vec3 uSunColor;
  uniform vec3 uShadowColor;
  uniform vec3 uAmbientColor;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uThreshold;
  uniform float uRange;
  uniform float uExtinction;
  uniform float uOpacity;
  uniform float uSteps;
  uniform float uFrame;

  out vec4 outColor;

  vec2 hitBox(vec3 origin, vec3 direction) {
    const vec3 boxMin = vec3(-0.5);
    const vec3 boxMax = vec3(0.5);
    vec3 inverseDirection = 1.0 / direction;
    vec3 t0 = (boxMin - origin) * inverseDirection;
    vec3 t1 = (boxMax - origin) * inverseDirection;
    vec3 nearPoint = min(t0, t1);
    vec3 farPoint = max(t0, t1);
    return vec2(
      max(nearPoint.x, max(nearPoint.y, nearPoint.z)),
      min(farPoint.x, min(farPoint.y, farPoint.z))
    );
  }

  float hash12(vec2 point) {
    vec3 p = fract(vec3(point.xyx) * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
  }

  float densityAt(vec3 coordinate) {
    float source = texture(uDensityMap, coordinate).r;
    return smoothstep(uThreshold - uRange, uThreshold + uRange, source);
  }

  void main() {
    vec3 rayDirection = normalize(vDirection);
    vec2 bounds = hitBox(vOrigin, rayDirection);
    if (bounds.x > bounds.y) discard;
    bounds.x = max(bounds.x, 0.0);

    float stepSize = (bounds.y - bounds.x) / max(1.0, uSteps);
    float jitter = hash12(gl_FragCoord.xy + uFrame) - 0.5;
    vec3 point = vOrigin + rayDirection * (bounds.x + jitter * stepSize);
    vec3 sunDirection = normalize(uSunDirection);
    float forwardScatter = pow(max(dot(rayDirection, sunDirection), 0.0), 12.0);

    vec3 accumulated = vec3(0.0);
    float transmittance = 1.0;

    for (int stepIndex = 0; stepIndex < 64; stepIndex += 1) {
      if (float(stepIndex) >= uSteps || transmittance < 0.025) break;
      vec3 coordinate = point + 0.5;
      float density = densityAt(coordinate);

      if (density > 0.002) {
        // Two short probes toward the sun approximate self-shadowing. This is
        // what gives the volume a silver edge, bright towers and a genuinely
        // shaded underside rather than one flat translucent colour.
        float lightMass = densityAt(coordinate + sunDirection * 0.035)
          + densityAt(coordinate + sunDirection * 0.085) * 0.7;
        float directLight = exp(-lightMass * 1.9);
        float powder = 1.0 - exp(-density * 5.0);
        float lighting = 0.22 + directLight * 0.72 + forwardScatter * powder * 0.45;
        vec3 sampleColor = mix(uShadowColor, uSunColor, clamp(lighting, 0.0, 1.15));
        sampleColor = mix(sampleColor, uAmbientColor, 0.12);

        float sampleAlpha = 1.0 - exp(-density * uExtinction * stepSize);
        accumulated += transmittance * sampleAlpha * sampleColor;
        transmittance *= 1.0 - sampleAlpha;
      }

      point += rayDirection * stepSize;
    }

    float alpha = (1.0 - transmittance) * uOpacity;
    if (alpha < 0.004) discard;

    // Match the scene's exponential-squared aerial perspective.
    float fogAmount = 1.0 - exp(-uFogDensity * uFogDensity * vFogDepth * vFogDepth);
    vec3 color = accumulated / max(0.001, 1.0 - transmittance);
    color = mix(color, uFogColor, clamp(fogAmount, 0.0, 1.0));
    outColor = vec4(color, alpha);
  }
`;

/**
 * Raymarched volumetric cumulus field.
 *
 * Each cloud is a real 3D density volume sampled along the view ray, based on
 * the official Three.js `webgl_volume_cloud` technique. Unlike billboard puffs,
 * it has thickness from every angle, can surround the camera, and self-shadows
 * along the sun direction. The number of volumes and ray steps follow the
 * quality preset so storms do not undo the frame-time governor.
 */
export class CloudLayer {
  readonly mesh = new THREE.Group();
  private readonly geometry = new THREE.BoxGeometry(1, 1, 1);
  private readonly densityTexture = buildDensityTexture();
  private readonly volumes: CloudVolume[] = [];
  private readonly drift = new THREE.Vector3();
  private readonly litColor = new THREE.Color();
  private readonly shadowColor = new THREE.Color();
  private readonly localSunDirection = new THREE.Vector3();
  private quality: QualityPreset;
  private cloudBaseMSL = Number.NaN;
  private elapsed = 0;
  private frame = 0;

  constructor(quality: QualityPreset = "high") {
    this.quality = quality;
    this.mesh.name = "volumetric-cloud-layer";
    this.mesh.renderOrder = 5;
    const random = mulberry32(0xc10d5);

    for (let index = 0; index < CLOUD_COUNT; index += 1) {
      const material = this.createMaterial();
      const cloud = new THREE.Mesh(this.geometry, material);
      const width = 1_900 + random() * 2_000;
      const depth = 1_500 + random() * 1_900;
      const height = 800 + random() * 700;
      cloud.scale.set(width, height, depth);
      cloud.rotation.y = random() * Math.PI * 2;
      cloud.frustumCulled = true;
      cloud.renderOrder = 5;
      cloud.name = `volumetric-cloud-${index}`;
      this.mesh.add(cloud);
      this.volumes.push({
        mesh: cloud,
        material,
        offset: new THREE.Vector3(
          (random() * 2 - 1) * FIELD_RADIUS,
          random() * 600 + height * 0.5,
          (random() * 2 - 1) * FIELD_RADIUS
        ),
        inverseRotation: cloud.quaternion.clone().invert(),
        rank: index / CLOUD_COUNT
      });
    }
  }

  private createMaterial(): THREE.RawShaderMaterial {
    return new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.BackSide,
      uniforms: {
        uDensityMap: { value: this.densityTexture },
        uCameraPosition: { value: new THREE.Vector3() },
        uSunDirection: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color(0xffffff) },
        uShadowColor: { value: FAIR_SHADOW.clone() },
        uAmbientColor: { value: new THREE.Color(0xa8bfd4) },
        uFogColor: { value: new THREE.Color(0x9fc4de) },
        uFogDensity: { value: 0.00012 },
        uThreshold: { value: 0.26 },
        uRange: { value: 0.06 },
        uExtinction: { value: 7.5 },
        uOpacity: { value: 0 },
        uSteps: { value: QUALITY[this.quality].steps },
        uFrame: { value: 0 }
      },
      vertexShader,
      fragmentShader
    });
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    const steps = QUALITY[quality].steps;
    for (const volume of this.volumes) volume.material.uniforms.uSteps.value = steps;
  }

  update(
    dt: number,
    weather: WeatherSample,
    cameraPosition: THREE.Vector3,
    sunDirection: THREE.Vector3,
    sunColor: THREE.Color,
    horizonColor: THREE.Color,
    dayFactor: number,
    originAltitudeMSL = 0,
    terrainElevationMSL = 0
  ): void {
    this.elapsed += dt;
    this.frame = (this.frame + 1) % 4_096;
    this.drift.x += Math.cos(weather.windDirection) * weather.windSpeed * dt;
    this.drift.z += Math.sin(weather.windDirection) * weather.windSpeed * dt;

    const targetBaseMSL = terrainElevationMSL + BASE_AGL;
    const jumped = Number.isFinite(this.cloudBaseMSL)
      && Math.abs(targetBaseMSL - this.cloudBaseMSL) > 1_500;
    this.cloudBaseMSL = !Number.isFinite(this.cloudBaseMSL) || jumped
      ? targetBaseMSL
      : THREE.MathUtils.lerp(this.cloudBaseMSL, targetBaseMSL, 1 - Math.exp(-0.08 * dt));
    const localBase = this.cloudBaseMSL - originAltitudeMSL;

    const storminess = THREE.MathUtils.smoothstep(weather.cloudiness, 0.55, 0.95);
    this.litColor
      .copy(sunColor)
      .lerp(WHITE, THREE.MathUtils.lerp(0.48, 0.78, dayFactor))
      .multiplyScalar(THREE.MathUtils.lerp(1.08, 0.62, storminess));
    this.shadowColor
      .copy(horizonColor)
      .lerp(FAIR_SHADOW, 0.58)
      .lerp(STORM_SHADOW, storminess)
      .multiplyScalar(THREE.MathUtils.lerp(0.95, 0.58, storminess) * (0.4 + 0.6 * dayFactor));

    const span = FIELD_RADIUS * 2;
    const qualityCount = QUALITY[this.quality].count;
    for (let index = 0; index < this.volumes.length; index += 1) {
      const volume = this.volumes[index];
      let relativeX = volume.offset.x + this.drift.x - cameraPosition.x;
      let relativeZ = volume.offset.z + this.drift.z - cameraPosition.z;
      relativeX -= span * Math.floor(relativeX / span + 0.5);
      relativeZ -= span * Math.floor(relativeZ / span + 0.5);
      volume.mesh.position.set(
        cameraPosition.x + relativeX,
        localBase + volume.offset.y,
        cameraPosition.z + relativeZ
      );

      const coverageFade = 1 - THREE.MathUtils.smoothstep(
        volume.rank,
        weather.cloudiness - 0.12,
        weather.cloudiness
      );
      const edge = Math.max(Math.abs(relativeX), Math.abs(relativeZ)) / FIELD_RADIUS;
      const edgeFade = 1 - THREE.MathUtils.smoothstep(edge, 0.78, 1);
      const opacity = coverageFade * edgeFade * THREE.MathUtils.lerp(0.68, 0.96, weather.cloudiness);
      volume.mesh.visible = index < qualityCount && opacity > 0.01;
      if (!volume.mesh.visible) continue;

      const uniforms = volume.material.uniforms;
      (uniforms.uCameraPosition.value as THREE.Vector3).copy(cameraPosition);
      this.localSunDirection.copy(sunDirection).applyQuaternion(volume.inverseRotation);
      this.localSunDirection.set(
        this.localSunDirection.x / volume.mesh.scale.x,
        this.localSunDirection.y / volume.mesh.scale.y,
        this.localSunDirection.z / volume.mesh.scale.z
      ).normalize();
      (uniforms.uSunDirection.value as THREE.Vector3).copy(this.localSunDirection);
      (uniforms.uSunColor.value as THREE.Color).copy(this.litColor);
      (uniforms.uShadowColor.value as THREE.Color).copy(this.shadowColor);
      (uniforms.uAmbientColor.value as THREE.Color).copy(horizonColor);
      uniforms.uThreshold.value = THREE.MathUtils.lerp(0.275, 0.2, storminess);
      uniforms.uExtinction.value = THREE.MathUtils.lerp(6.6, 9.2, storminess);
      uniforms.uOpacity.value = opacity;
      uniforms.uFrame.value = this.frame + index * 17;
    }
  }

  setFog(color: THREE.Color, density: number): void {
    for (const volume of this.volumes) {
      (volume.material.uniforms.uFogColor.value as THREE.Color).copy(color);
      volume.material.uniforms.uFogDensity.value = density;
    }
  }

  dispose(): void {
    this.mesh.clear();
    this.geometry.dispose();
    this.densityTexture.dispose();
    for (const volume of this.volumes) volume.material.dispose();
  }
}
