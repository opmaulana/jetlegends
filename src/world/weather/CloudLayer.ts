import * as THREE from "three";
import { ImprovedNoise } from "three/examples/jsm/math/ImprovedNoise.js";
import type { QualityPreset } from "../../game/store";
import type { CivilizationRenderBudget } from "../../game/AdaptiveQuality";
import type { WeatherSample } from "./WeatherTypes";
import type { CloudStateSample } from "./CloudStateField";
import type { CloudMacroPatch } from "./CloudObservationField";

const CLOUD_COUNT = 28;
const NEAR_FIELD_RADIUS = 16_000;
const DEFAULT_BASE_AGL = 1_500;
const NOISE_SIZE = 64;
const EARTH_RADIUS_METRES = 6_378_137;

const WHITE = new THREE.Color(0xffffff);
const FAIR_SHADOW = new THREE.Color(0xb8c9dc);
const STORM_SHADOW = new THREE.Color(0x303746);

interface CloudVolume {
  mesh: THREE.Mesh<THREE.BoxGeometry, THREE.RawShaderMaterial>;
  material: THREE.RawShaderMaterial;
  offset: THREE.Vector3;
  inverseRotation: THREE.Quaternion;
  baseScale: THREE.Vector3;
  bandRank: number;
  band: CloudBand;
}

type CloudBand = "low" | "mid" | "high";

const CLOUD_PROFILE: Record<
  CloudBand,
  {
    baseOffset: number;
    phaseForward: number;
    phaseBack: number;
    silverLining: number;
    baseDarkening: number;
    erosion: number;
  }
> = {
  // Cumulus / stratocumulus: cellular billows and a shaded flat base.
  low: {
    baseOffset: 0,
    phaseForward: 0.6,
    phaseBack: -0.2,
    silverLining: 0.4,
    baseDarkening: 0.35,
    erosion: 0.35
  },
  // Altocumulus / altostratus: thinner, softer mid-level patches.
  mid: {
    baseOffset: 2_300,
    phaseForward: 0.45,
    phaseBack: -0.2,
    silverLining: 0.28,
    baseDarkening: 0.2,
    erosion: 0.24
  },
  // Cirrus / cirrostratus: elongated ice-crystal wisps with strong forward scatter.
  high: {
    baseOffset: 6_200,
    phaseForward: 0.78,
    phaseBack: -0.12,
    silverLining: 0.5,
    baseDarkening: 0.05,
    erosion: 0.5
  }
};

const QUALITY: Record<QualityPreset, { count: number; steps: number }> = {
  low: { count: 8, steps: 18 },
  medium: { count: 12, steps: 26 },
  high: { count: 18, steps: 32 },
  ultra: { count: 24, steps: 44 }
};

export function cloudBaseRenderY(
  terrainElevationMSL: number,
  originAltitudeMSL: number,
  baseAGL = DEFAULT_BASE_AGL
): number {
  return terrainElevationMSL + baseAGL - originAltitudeMSL;
}

export function cloudBaseAGLForWeather(weather: WeatherSample): number {
  const observed = weather.cloudBaseAGL;
  if (Number.isFinite(observed)) return THREE.MathUtils.clamp(observed!, 80, 3_200);
  const lowering = THREE.MathUtils.clamp(
    weather.rainIntensity * 0.48 + weather.fogDensity * 1_100 + weather.cloudiness * 0.12,
    0,
    0.72
  );
  return THREE.MathUtils.lerp(DEFAULT_BASE_AGL, 620, lowering);
}

/** Highest materially occupied layer, used by the broad above-cloud deck. */
export function cloudDeckTopMSL(weather: WeatherSample, terrainElevationMSL: number): number {
  const base = terrainElevationMSL + cloudBaseAGLForWeather(weather);
  const mid = weather.midCloudiness ?? weather.cloudiness * 0.45;
  const high = weather.highCloudiness ?? weather.cloudiness * 0.3;
  if (high > 0.16) return base + 7_200;
  if (mid > 0.16) return base + 3_800;
  return base + 1_550;
}

/** Footprint needed to keep the cloud sheet beneath an expanding high view. */
export function cloudFieldRadiusForAltitude(cameraMSL: number, deckTopMSL: number): number {
  const above = Math.max(0, cameraMSL - deckTopMSL);
  const horizon = Math.sqrt(above * (2 * EARTH_RADIUS_METRES + above));
  return THREE.MathUtils.clamp(horizon * 1.04, NEAR_FIELD_RADIUS, 3_200_000);
}

export function aboveWeatherDeckOpacity(
  cameraMSL: number,
  deckTopMSL: number,
  coverage: number
): number {
  const emergence = THREE.MathUtils.smoothstep(cameraMSL - deckTopMSL, 80, 1_400);
  return emergence * THREE.MathUtils.clamp(coverage, 0, 1);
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
  // RGBA stores a reusable shape/detail/erosion volume as recommended by the
  // procedural-clouds reference. It costs 1 MiB at 64³ and avoids evaluating
  // multi-octave noise inside every ray step.
  const data = new Uint8Array(NOISE_SIZE ** 3 * 4);
  const noise = new ImprovedNoise();
  let index = 0;

  for (let z = 0; z < NOISE_SIZE; z += 1) {
    for (let y = 0; y < NOISE_SIZE; y += 1) {
      for (let x = 0; x < NOISE_SIZE; x += 1) {
        const nx = (x + 0.5) / NOISE_SIZE - 0.5;
        const ny = (y + 0.5) / NOISE_SIZE - 0.5;
        const nz = (z + 0.5) / NOISE_SIZE - 0.5;
        // ── Cumuliform envelope ───────────────────────────────────────────
        // A plain ellipsoid makes every cloud the same ovoid, which is most of
        // what reads as "cotton ball". Real cumulus is not radially symmetric:
        // it has a nearly flat base where the air condenses at one altitude,
        // and a turreted top where convection pushes lobes up to different
        // heights. So the horizontal extent is modulated by a low-frequency
        // noise (a lumpy plan-form rather than a circle) and the vertical
        // profile is asymmetric — abrupt underneath, billowing above.
        const plan = noise.noise(x * 0.038 + 71, 4.5, z * 0.038 - 39);
        const planRadius = 0.92 + plan * 0.34;
        const radial = Math.hypot((nx * 1.05) / planRadius, ny * 1.35, (nz * 1.05) / planRadius);
        const envelope = Math.max(0, 1 - radial * 2);
        const base = noise.noise(x * 0.055, y * 0.072, z * 0.055);
        const detail = noise.noise(x * 0.13 + 17, y * 0.16 + 9, z * 0.13 - 11);
        const fine = noise.noise(x * 0.29 - 5, y * 0.31 + 23, z * 0.29 + 7);
        const billow = THREE.MathUtils.clamp(0.58 + base * 0.3 + detail * 0.16 + fine * 0.07, 0, 1);
        // Turrets: the top surface is pushed up by the same broad noise, so
        // lobes reach different heights instead of sharing one dome.
        const turret = 0.24 + plan * 0.16 + detail * 0.08;
        const verticalBuild =
          THREE.MathUtils.smoothstep(ny, -0.5, -0.34) *
          (1 - THREE.MathUtils.smoothstep(ny, turret, turret + 0.26));
        const offset = index * 4;
        data[offset] = Math.round(255 * billow * envelope * envelope * verticalBuild);
        data[offset + 1] = Math.round(255 * THREE.MathUtils.clamp(detail * 0.5 + 0.5, 0, 1));
        data[offset + 2] = Math.round(255 * THREE.MathUtils.clamp(fine * 0.5 + 0.5, 0, 1));
        data[offset + 3] = 255;
        index += 1;
      }
    }
  }

  const texture = new THREE.Data3DTexture(data, NOISE_SIZE, NOISE_SIZE, NOISE_SIZE);
  texture.format = THREE.RGBAFormat;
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
  uniform float uPhaseForward;
  uniform float uPhaseBack;
  uniform float uSilverLining;
  uniform float uBaseDarkening;
  uniform float uErosion;
  /** Domain-warp displacement, in volume units. Larger = more contorted. */
  uniform float uWarp;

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
    // ── Domain warp ─────────────────────────────────────────────────────────
    // The single most effective thing that separates a cloud from a blob. The
    // sample position is displaced by a low-frequency read of the same volume
    // before the shape is read, which bends the envelope's contours into
    // themselves: lobes lean and overhang, the silhouette stops being an
    // ellipsoid with noise subtracted from it, and no two directions through
    // the cloud look alike. One extra texture fetch buys all of it.
    vec3 warpSample = texture(uDensityMap, coordinate * 0.42 + vec3(0.31, 0.17, 0.53)).gba;
    vec3 warped = coordinate + (warpSample - 0.5) * uWarp;

    vec4 noise = texture(uDensityMap, warped);
    // Large Perlin billows minus high-frequency erosion: the edge breaks into
    // cauliflower lobes without spending five FBM octaves per ray step. Both
    // erosion bands bite a little harder than a plain subtraction would, so
    // the boundary shreds instead of fading uniformly to nothing.
    float erosion = max(0.0, noise.g - 0.44) * 0.42
      + max(0.0, noise.b - 0.50) * 0.26;
    float source = max(0.0, noise.r - erosion * uErosion);
    return smoothstep(uThreshold - uRange, uThreshold + uRange, source);
  }

  float henyeyGreenstein(float cosTheta, float g) {
    float g2 = g * g;
    return (1.0 - g2) /
      (12.56636 * pow(max(0.001, 1.0 + g2 - 2.0 * g * cosTheta), 1.5));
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
    float cosTheta = dot(-rayDirection, sunDirection);
    float phase = henyeyGreenstein(cosTheta, uPhaseForward) * 0.7
      + henyeyGreenstein(cosTheta, uPhaseBack) * 0.3;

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
        // Beer-powder lighting keeps thin edges luminous while thick cores
        // absorb light. The two-lobe phase term adds the strong forward glow
        // and softer backscatter characteristic of water/ice clouds.
        float beer = exp(-lightMass * uExtinction * 0.14);
        float powder = 1.0 - exp(-density * 5.0);
        float silver = phase * powder * uSilverLining * 7.5;
        float baseLift = mix(1.0 - uBaseDarkening, 1.0, smoothstep(0.08, 0.72, coordinate.y));
        float lighting = (0.2 + directLight * beer * 0.68 + silver) * baseLift;
        vec3 sampleColor = mix(uShadowColor, uSunColor, clamp(lighting, 0.0, 1.15));
        sampleColor = mix(sampleColor, uAmbientColor, 0.12);

        // Beer-Lambert extinction along the view ray.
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

const deckVertexShader = /* glsl */ `
  varying vec2 vUv;
  uniform float uRadius;
  void main() {
    vUv = uv;
    vec3 curvedPosition = position;
    // The deck is tangent at the aircraft. Bow its distant vertices down to the
    // same Earth curvature as Cesium so the cloud horizon follows the globe.
    curvedPosition.z -= dot(position.xy, position.xy)
      * uRadius * uRadius / (2.0 * 6378137.0);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(curvedPosition, 1.0);
  }
`;

const deckFragmentShader = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform vec3 uLightColor;
  uniform vec3 uShadowColor;
  uniform vec2 uOffset;
  uniform float uLowCoverage;
  uniform float uMidCoverage;
  uniform float uHighCoverage;
  uniform float uOpacity;
  uniform float uScale;
  uniform float uSoftness;
  uniform sampler2D uObservationMap;
  uniform float uObservationWeight;

  float hash21(vec2 point) {
    point = fract(point * vec2(123.34, 456.21));
    point += dot(point, point + 45.32);
    return fract(point.x * point.y);
  }

  float valueNoise(vec2 point) {
    vec2 cell = floor(point);
    vec2 fraction = fract(point);
    fraction = fraction * fraction * (3.0 - 2.0 * fraction);
    return mix(
      mix(hash21(cell), hash21(cell + vec2(1.0, 0.0)), fraction.x),
      mix(hash21(cell + vec2(0.0, 1.0)), hash21(cell + 1.0), fraction.x),
      fraction.y
    );
  }

  float fbm(vec2 point) {
    float value = 0.0;
    float amplitude = 0.55;
    mat2 rotation = mat2(0.8, -0.6, 0.6, 0.8);
    for (int octave = 0; octave < 4; octave += 1) {
      value += valueNoise(point) * amplitude;
      point = rotation * point * 2.03 + 13.7;
      amplitude *= 0.5;
    }
    return value;
  }

  void main() {
    vec2 centred = vUv - 0.5;
    vec2 point = centred * uScale + uOffset;
    vec3 observedCoverage = texture2D(uObservationMap, vUv).rgb;
    float lowCoverage = mix(uLowCoverage, observedCoverage.r, uObservationWeight);
    float midCoverage = mix(uMidCoverage, observedCoverage.g, uObservationWeight);
    float highCoverage = mix(uHighCoverage, observedCoverage.b, uObservationWeight);

    // Low cumulus / stratocumulus: cellular towers with eroded cauliflower
    // edges. Mid cloud: broader, softer sheets. High cirrus: stretched,
    // filamentary ice patterns. One shader evaluates all three so the orbital
    // view remains a single draw call even when live weather occupies every
    // altitude band.
    float lowBroad = fbm(point * 1.18);
    float lowDetail = fbm(point * 3.15 - 9.3);
    float lowDensity = lowBroad * 0.74 + lowDetail * 0.26;
    float lowThreshold = mix(0.82, 0.49, lowCoverage);
    float lowCloud = smoothstep(
      lowThreshold - uSoftness,
      lowThreshold + uSoftness,
      lowDensity
    ) * smoothstep(0.01, 0.12, lowCoverage);
    lowCloud *= mix(0.5, 1.0, smoothstep(0.3, 0.82, lowDetail));

    float midBroad = fbm(point * 0.54 + vec2(19.7, -8.1));
    float midDetail = fbm(point * 1.22 - vec2(4.0, 23.0));
    float midDensity = midBroad * 0.86 + midDetail * 0.14;
    float midThreshold = mix(0.84, 0.47, midCoverage);
    float midCloud = smoothstep(
      midThreshold - uSoftness * 1.6,
      midThreshold + uSoftness * 1.6,
      midDensity
    ) * smoothstep(0.01, 0.12, midCoverage) * 0.82;

    vec2 cirrusPoint = vec2(point.x * 0.25 + point.y * 0.08, point.y * 2.7);
    float highBroad = fbm(cirrusPoint + vec2(43.0, 11.0));
    float highDetail = valueNoise(cirrusPoint * 3.4 - 7.0);
    float highDensity = highBroad * smoothstep(0.26, 0.78, highDetail);
    float highThreshold = mix(0.82, 0.42, highCoverage);
    float highCloud = smoothstep(
      highThreshold - uSoftness * 0.72,
      highThreshold + uSoftness * 0.72,
      highDensity
    ) * smoothstep(0.01, 0.12, highCoverage) * 0.66;

    float cloud = 1.0
      - (1.0 - lowCloud) * (1.0 - midCloud) * (1.0 - highCloud);
    float edge = 1.0 - smoothstep(0.42, 0.5, length(centred));
    float alpha = cloud * edge * uOpacity;
    if (alpha < 0.003) discard;
    float lighting = smoothstep(
      0.28,
      0.9,
      max(lowDensity * lowCloud, max(midDensity * midCloud, highDensity * highCloud))
    );
    vec3 color = mix(uShadowColor, uLightColor, lighting);
    color += uLightColor * highCloud * 0.12;
    gl_FragColor = vec4(color, alpha);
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
  private readonly deckGeometry = new THREE.PlaneGeometry(2, 2, 48, 48);
  private readonly densityTexture = buildDensityTexture();
  private readonly volumes: CloudVolume[] = [];
  // RGBA, not RGB: three uploads data textures through `texStorage2D`, which
  // only accepts sized internal formats. The legacy RGB constant resolves to
  // unsized GL_RGB, so an RGB observation texture fails to allocate on every
  // context and leaves the macro cloud sampler reading an incomplete texture.
  private observationTexture = new THREE.DataTexture(
    new Uint8Array([0, 0, 0, 255]),
    1,
    1,
    THREE.RGBAFormat
  );
  private observationPatchKey = "";
  private readonly cloudDeckMaterial = this.createDeckMaterial();
  private readonly fogDeckMaterial = this.createDeckMaterial();
  private readonly cloudDeck = new THREE.Mesh(this.deckGeometry, this.cloudDeckMaterial);
  private readonly fogDeck = new THREE.Mesh(this.deckGeometry, this.fogDeckMaterial);
  private readonly drift = new THREE.Vector3();
  private readonly litColor = new THREE.Color();
  private readonly shadowColor = new THREE.Color();
  private readonly localSunDirection = new THREE.Vector3();
  private quality: QualityPreset;
  private adaptiveSteps: number;
  private adaptiveVolumeCount: number;
  private microDetail = 1;
  private cloudBaseMSL = Number.NaN;
  private elapsed = 0;
  private frame = 0;

  constructor(quality: QualityPreset = "high") {
    this.quality = quality;
    this.adaptiveSteps = QUALITY[quality].steps;
    this.adaptiveVolumeCount = QUALITY[quality].count;
    this.mesh.name = "volumetric-cloud-layer";
    this.mesh.renderOrder = 5;
    this.observationTexture.colorSpace = THREE.NoColorSpace;
    this.observationTexture.minFilter = THREE.LinearFilter;
    this.observationTexture.magFilter = THREE.LinearFilter;
    this.observationTexture.needsUpdate = true;
    for (const [deck, order, name] of [
      [this.fogDeck, 3, "live-weather-fog-deck"],
      [this.cloudDeck, 4, "live-weather-cloud-deck"]
    ] as const) {
      deck.rotation.x = -Math.PI / 2;
      deck.renderOrder = order;
      deck.frustumCulled = false;
      deck.visible = false;
      deck.name = name;
      this.mesh.add(deck);
    }
    const random = mulberry32(0xc10d5);
    const bandCounts: Record<CloudBand, number> = { low: 0, mid: 0, high: 0 };
    const bandTotals: Record<CloudBand, number> = { low: 14, mid: 7, high: 7 };

    for (let index = 0; index < CLOUD_COUNT; index += 1) {
      // Interleave bands so every quality preset retains low, mid and high
      // structure instead of allocating its whole budget to the lowest deck.
      const band: CloudBand = index % 4 === 1 ? "mid" : index % 4 === 3 ? "high" : "low";
      const material = this.createMaterial(band);
      const cloud = new THREE.Mesh(this.geometry, material);
      const width =
        band === "high"
          ? 7_000 + random() * 4_000
          : band === "mid"
            ? 3_500 + random() * 2_500
            : 2_600 + random() * 2_200;
      const depth =
        band === "high"
          ? 750 + random() * 1_100
          : band === "mid"
            ? 2_200 + random() * 2_200
            : 2_100 + random() * 2_200;
      const height =
        band === "high"
          ? 220 + random() * 280
          : band === "mid"
            ? 500 + random() * 600
            : 900 + random() * 900;
      const bandRank = bandCounts[band] / bandTotals[band];
      const angle = bandRank * Math.PI * 2 + (random() - 0.5) * 0.42;
      const radius = NEAR_FIELD_RADIUS * (0.16 + random() * 0.74);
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
          Math.cos(angle) * radius,
          CLOUD_PROFILE[band].baseOffset + random() * (band === "low" ? 600 : 900) + height * 0.5,
          Math.sin(angle) * radius
        ),
        inverseRotation: cloud.quaternion.clone().invert(),
        baseScale: cloud.scale.clone(),
        bandRank,
        band
      });
      bandCounts[band] += 1;
    }
  }

  private createMaterial(band: CloudBand): THREE.RawShaderMaterial {
    const profile = CLOUD_PROFILE[band];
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
        uFrame: { value: 0 },
        uPhaseForward: { value: profile.phaseForward },
        uPhaseBack: { value: profile.phaseBack },
        uSilverLining: { value: profile.silverLining },
        uBaseDarkening: { value: profile.baseDarkening },
        uErosion: { value: profile.erosion },
        uWarp: { value: 0.14 }
      },
      vertexShader,
      fragmentShader
    });
  }

  private createDeckMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      uniforms: {
        uLightColor: { value: new THREE.Color(0xeaf4fa) },
        uShadowColor: { value: new THREE.Color(0x8395a5) },
        uOffset: { value: new THREE.Vector2() },
        uLowCoverage: { value: 0.5 },
        uMidCoverage: { value: 0.25 },
        uHighCoverage: { value: 0.15 },
        uOpacity: { value: 0 },
        uScale: { value: 9 },
        uSoftness: { value: 0.08 },
        uRadius: { value: NEAR_FIELD_RADIUS },
        uObservationMap: { value: this.observationTexture },
        uObservationWeight: { value: 0 }
      },
      vertexShader: deckVertexShader,
      fragmentShader: deckFragmentShader
    });
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    const steps = Math.min(QUALITY[quality].steps, this.adaptiveSteps);
    for (const volume of this.volumes) volume.material.uniforms.uSteps.value = steps;
  }

  /** Apply the shared governor; macro decks remain independent and present. */
  setRenderBudget(budget: CivilizationRenderBudget): void {
    this.adaptiveSteps = Math.max(
      12,
      Math.min(QUALITY[this.quality].steps, budget.cloudRaymarchSteps)
    );
    this.adaptiveVolumeCount = Math.max(
      4,
      Math.min(
        QUALITY[this.quality].count,
        Math.round(QUALITY[this.quality].count * budget.cloudMesoQuality)
      )
    );
    this.microDetail = Math.max(0.2, Math.min(1, budget.cloudShadowQuality));
    for (const volume of this.volumes) volume.material.uniforms.uSteps.value = this.adaptiveSteps;
  }

  get telemetry(): { raymarchSteps: number; visibleVolumes: number; resolutionScale: number } {
    return {
      raymarchSteps: this.adaptiveSteps,
      visibleVolumes: this.volumes.filter((volume) => volume.mesh.visible).length,
      // Volumes currently share the transparent Three buffer. This is explicit
      // so telemetry never pretends a separate half-resolution target exists.
      resolutionScale: 1
    };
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
    terrainElevationMSL = 0,
    cameraAltitudeMSL = originAltitudeMSL + cameraPosition.y,
    fogTopMSL = terrainElevationMSL + 500,
    latitude = 0,
    longitude = 0,
    cloudState?: CloudStateSample,
    observationPatch?: CloudMacroPatch | null
  ): void {
    if (cloudState) {
      weather = {
        ...weather,
        cloudiness: Math.max(
          cloudState.lowCoverage,
          cloudState.midCoverage,
          cloudState.highCoverage
        ),
        lowCloudiness: cloudState.lowCoverage,
        midCloudiness: cloudState.midCoverage,
        highCloudiness: cloudState.highCoverage,
        cloudBaseAGL: cloudState.cloudBaseAGL,
        windSpeed: Math.hypot(
          cloudState.motionEastMetersPerSecond,
          cloudState.motionNorthMetersPerSecond
        ),
        windDirection: Math.atan2(
          cloudState.motionNorthMetersPerSecond,
          cloudState.motionEastMetersPerSecond
        )
      };
    }
    this.elapsed += dt;
    this.frame = (this.frame + 1) % 4_096;
    this.drift.x += Math.cos(weather.windDirection) * weather.windSpeed * dt;
    this.drift.z += Math.sin(weather.windDirection) * weather.windSpeed * dt;

    // Clamp the terrain the deck is hung from.
    //
    // Nothing on the Three layer can be occluded by the Cesium globe — the two
    // renderers deliberately share no depth buffer — so a cloud volume placed
    // below the surface does not disappear behind the ground, it paints
    // straight through it. When the terrain sample went bad (it reached
    // −46,669 m while tiles were streaming) the whole deck sank underground and
    // showed up as pale rectangles strewn across the runway and the bay. The
    // sample is bounded at source now; this makes the failure unreachable from
    // here as well, because the symptom is so much worse than a deck at
    // slightly the wrong height.
    const groundedMSL = THREE.MathUtils.clamp(terrainElevationMSL, -500, 9_000);
    const targetBaseMSL = groundedMSL + cloudBaseAGLForWeather(weather);
    const jumped =
      Number.isFinite(this.cloudBaseMSL) && Math.abs(targetBaseMSL - this.cloudBaseMSL) > 1_500;
    this.cloudBaseMSL =
      !Number.isFinite(this.cloudBaseMSL) || jumped
        ? targetBaseMSL
        : THREE.MathUtils.lerp(this.cloudBaseMSL, targetBaseMSL, 1 - Math.exp(-0.08 * dt));
    const localBase = this.cloudBaseMSL - originAltitudeMSL;
    const deckTopMSL = cloudState
      ? groundedMSL + cloudState.cloudTopAGL
      : cloudDeckTopMSL(weather, groundedMSL);
    const deckRadius = cloudFieldRadiusForAltitude(cameraAltitudeMSL, deckTopMSL);
    const volumeRadius = THREE.MathUtils.clamp(
      NEAR_FIELD_RADIUS + Math.max(0, cameraAltitudeMSL - deckTopMSL) * 1.45,
      NEAR_FIELD_RADIUS,
      72_000
    );
    const fieldScale = volumeRadius / NEAR_FIELD_RADIUS;

    const storminess = THREE.MathUtils.smoothstep(weather.cloudiness, 0.55, 0.95);
    this.litColor
      .copy(sunColor)
      .lerp(WHITE, THREE.MathUtils.lerp(0.48, 0.78, dayFactor))
      .multiplyScalar(
        THREE.MathUtils.lerp(1.08, 0.62, storminess) * THREE.MathUtils.lerp(0.16, 1, dayFactor)
      );
    this.shadowColor
      .copy(horizonColor)
      .lerp(FAIR_SHADOW, 0.58)
      .lerp(STORM_SHADOW, storminess)
      .multiplyScalar(THREE.MathUtils.lerp(0.95, 0.58, storminess) * (0.4 + 0.6 * dayFactor));

    const span = volumeRadius * 2;
    const qualityCount = this.adaptiveVolumeCount;
    const detailFade =
      1 - THREE.MathUtils.smoothstep(cameraAltitudeMSL - deckTopMSL, 18_000, 48_000);
    for (let index = 0; index < this.volumes.length; index += 1) {
      const volume = this.volumes[index];
      let relativeX = volume.offset.x * fieldScale + this.drift.x - cameraPosition.x;
      let relativeZ = volume.offset.z * fieldScale + this.drift.z - cameraPosition.z;
      relativeX -= span * Math.floor(relativeX / span + 0.5);
      relativeZ -= span * Math.floor(relativeZ / span + 0.5);
      const horizontalScale = THREE.MathUtils.lerp(1, Math.min(4, fieldScale), 0.72);
      volume.mesh.scale.set(
        volume.baseScale.x * horizontalScale,
        volume.baseScale.y,
        volume.baseScale.z * horizontalScale
      );
      volume.mesh.position.set(
        cameraPosition.x + relativeX,
        localBase + volume.offset.y,
        cameraPosition.z + relativeZ
      );

      const bandCoverage =
        volume.band === "low"
          ? (weather.lowCloudiness ?? weather.cloudiness)
          : volume.band === "mid"
            ? (weather.midCloudiness ?? weather.cloudiness * 0.45)
            : (weather.highCloudiness ?? weather.cloudiness * 0.3);
      const coverageFade =
        1 - THREE.MathUtils.smoothstep(volume.bandRank, bandCoverage - 0.12, bandCoverage);
      const edge = Math.max(Math.abs(relativeX), Math.abs(relativeZ)) / volumeRadius;
      const edgeFade = 1 - THREE.MathUtils.smoothstep(edge, 0.78, 1);
      const opacity =
        coverageFade * edgeFade * detailFade * THREE.MathUtils.lerp(0.62, 0.96, bandCoverage);
      volume.mesh.visible = index < qualityCount && opacity > 0.01;
      if (!volume.mesh.visible) continue;

      const uniforms = volume.material.uniforms;
      (uniforms.uCameraPosition.value as THREE.Vector3).copy(cameraPosition);
      this.localSunDirection.copy(sunDirection).applyQuaternion(volume.inverseRotation);
      this.localSunDirection
        .set(
          this.localSunDirection.x / volume.mesh.scale.x,
          this.localSunDirection.y / volume.mesh.scale.y,
          this.localSunDirection.z / volume.mesh.scale.z
        )
        .normalize();
      (uniforms.uSunDirection.value as THREE.Vector3).copy(this.localSunDirection);
      (uniforms.uSunColor.value as THREE.Color).copy(this.litColor);
      (uniforms.uShadowColor.value as THREE.Color).copy(this.shadowColor);
      (uniforms.uAmbientColor.value as THREE.Color).copy(horizonColor);
      uniforms.uThreshold.value = THREE.MathUtils.lerp(0.275, 0.2, storminess);
      uniforms.uExtinction.value = THREE.MathUtils.lerp(6.6, 9.2, storminess);
      if (cloudState) {
        const optical = THREE.MathUtils.clamp(cloudState.opticalThickness / 30, 0, 1);
        uniforms.uThreshold.value -= optical * 0.035;
        uniforms.uExtinction.value *= THREE.MathUtils.lerp(0.85, 1.35, optical);
        uniforms.uErosion.value =
          cloudState.phase === "ice" ? 0.32 : cloudState.phase === "liquid" ? 0.12 : 0.21;
      }
      // Convective air contorts the shape more, and each cloud in the field
      // gets its own warp so a scattered sky is not one form repeated. The
      // golden-ratio step keeps neighbouring instances visibly different
      // without any of them drifting far from the weather's own character.
      uniforms.uWarp.value =
        THREE.MathUtils.lerp(0.11, 0.2, storminess) *
        (0.82 + ((index * 0.61803398875) % 1) * 0.36) *
        this.microDetail;
      uniforms.uOpacity.value = opacity;
      uniforms.uFrame.value = this.frame + index * 17;
    }

    this.updateBroadDecks(
      weather,
      cameraPosition,
      cameraAltitudeMSL,
      originAltitudeMSL,
      deckTopMSL,
      fogTopMSL,
      deckRadius,
      latitude,
      longitude,
      cloudState,
      observationPatch
    );
  }

  /**
   * Cheap, planet-scale sheets retain visible weather beneath a climbing
   * aircraft after the nearby raymarched volumes become too small to cover the
   * camera footprint. They use geographic phase, so floating-origin rebases do
   * not make the satellite cloud pattern jump.
   */
  private updateBroadDecks(
    weather: WeatherSample,
    cameraPosition: THREE.Vector3,
    cameraAltitudeMSL: number,
    originAltitudeMSL: number,
    cloudTopMSL: number,
    fogTopMSL: number,
    fieldRadius: number,
    latitude: number,
    longitude: number,
    cloudState?: CloudStateSample,
    observationPatch?: CloudMacroPatch | null
  ): void {
    const low = weather.lowCloudiness ?? weather.cloudiness;
    const mid = weather.midCloudiness ?? weather.cloudiness * 0.45;
    const high = weather.highCloudiness ?? weather.cloudiness * 0.3;
    const coverage = THREE.MathUtils.clamp(Math.max(weather.cloudiness, low, mid, high), 0, 1);
    const cloudOpacity =
      aboveWeatherDeckOpacity(cameraAltitudeMSL, cloudTopMSL, coverage) *
      THREE.MathUtils.lerp(0.46, 0.85, coverage);
    this.cloudDeck.visible = cloudOpacity > 0.008;
    if (this.cloudDeck.visible) {
      this.cloudDeck.position.set(
        cameraPosition.x,
        cloudTopMSL - originAltitudeMSL,
        cameraPosition.z
      );
      this.cloudDeck.scale.set(fieldRadius, fieldRadius, 1);
      this.cloudDeckMaterial.uniforms.uLowCoverage.value = low;
      this.cloudDeckMaterial.uniforms.uMidCoverage.value = mid;
      this.cloudDeckMaterial.uniforms.uHighCoverage.value = high;
      this.cloudDeckMaterial.uniforms.uOpacity.value = cloudOpacity;
      this.cloudDeckMaterial.uniforms.uScale.value = THREE.MathUtils.lerp(7.5, 12, high);
      this.cloudDeckMaterial.uniforms.uSoftness.value = THREE.MathUtils.lerp(
        0.035,
        0.075,
        coverage
      );
      this.cloudDeckMaterial.uniforms.uRadius.value = fieldRadius;
      this.updateObservationTexture(observationPatch);
      this.cloudDeckMaterial.uniforms.uObservationWeight.value =
        observationPatch && cloudState ? cloudState.assimilationWeight : 0;
      (this.cloudDeckMaterial.uniforms.uLightColor.value as THREE.Color).copy(this.litColor);
      (this.cloudDeckMaterial.uniforms.uShadowColor.value as THREE.Color).copy(this.shadowColor);
      (this.cloudDeckMaterial.uniforms.uOffset.value as THREE.Vector2).set(
        longitude * 0.19 + this.drift.x / 42_000,
        latitude * 0.19 + this.drift.z / 42_000
      );
    }

    const fogStrength = THREE.MathUtils.clamp(
      weather.fogDensity * 2_100 + weather.rainIntensity * 0.18,
      0,
      1
    );
    const fogOpacity =
      aboveWeatherDeckOpacity(cameraAltitudeMSL, fogTopMSL, fogStrength) *
      THREE.MathUtils.lerp(0.2, 0.52, fogStrength);
    this.fogDeck.visible = fogOpacity > 0.008;
    if (this.fogDeck.visible) {
      const fogRadius = cloudFieldRadiusForAltitude(cameraAltitudeMSL, fogTopMSL);
      this.fogDeck.position.set(cameraPosition.x, fogTopMSL - originAltitudeMSL, cameraPosition.z);
      this.fogDeck.scale.set(fogRadius, fogRadius, 1);
      this.fogDeckMaterial.uniforms.uLowCoverage.value = THREE.MathUtils.lerp(
        0.62,
        0.94,
        fogStrength
      );
      this.fogDeckMaterial.uniforms.uMidCoverage.value = 0;
      this.fogDeckMaterial.uniforms.uHighCoverage.value = 0;
      this.fogDeckMaterial.uniforms.uOpacity.value = fogOpacity;
      this.fogDeckMaterial.uniforms.uScale.value = 5.2;
      this.fogDeckMaterial.uniforms.uSoftness.value = 0.24;
      this.fogDeckMaterial.uniforms.uRadius.value = fogRadius;
      this.fogDeckMaterial.uniforms.uObservationWeight.value = 0;
      (this.fogDeckMaterial.uniforms.uLightColor.value as THREE.Color).copy(this.litColor);
      (this.fogDeckMaterial.uniforms.uShadowColor.value as THREE.Color)
        .copy(this.shadowColor)
        .lerp(this.litColor, 0.55);
      (this.fogDeckMaterial.uniforms.uOffset.value as THREE.Vector2).set(
        longitude * 0.11 + this.drift.x / 64_000,
        latitude * 0.11 + this.drift.z / 64_000
      );
    }
  }

  private updateObservationTexture(patch?: CloudMacroPatch | null): void {
    if (!patch) return;
    const key = `${patch.revision}:${patch.latitude.toFixed(2)}:${patch.longitude.toFixed(2)}:${patch.radiusMeters}:${patch.size}`;
    if (key === this.observationPatchKey) return;
    const replacement = new THREE.DataTexture(
      new Uint8Array(patch.coverage),
      patch.size,
      patch.size,
      THREE.RGBAFormat
    );
    replacement.colorSpace = THREE.NoColorSpace;
    replacement.minFilter = THREE.LinearFilter;
    replacement.magFilter = THREE.LinearFilter;
    replacement.wrapS = THREE.ClampToEdgeWrapping;
    replacement.wrapT = THREE.ClampToEdgeWrapping;
    replacement.needsUpdate = true;
    const previous = this.observationTexture;
    this.observationTexture = replacement;
    this.cloudDeckMaterial.uniforms.uObservationMap.value = replacement;
    this.fogDeckMaterial.uniforms.uObservationMap.value = replacement;
    this.observationPatchKey = key;
    previous.dispose();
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
    this.deckGeometry.dispose();
    this.densityTexture.dispose();
    this.observationTexture.dispose();
    this.cloudDeckMaterial.dispose();
    this.fogDeckMaterial.dispose();
    for (const volume of this.volumes) volume.material.dispose();
  }
}
