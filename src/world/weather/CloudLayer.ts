import * as THREE from "three";
import type { Look } from "../../game/postfx/LookGrade";
import { ImprovedNoise } from "three/examples/jsm/math/ImprovedNoise.js";
import type { QualityPreset } from "../../game/store";
import type { CivilizationRenderBudget } from "../../game/AdaptiveQuality";
import type { WeatherSample } from "./WeatherTypes";
import type { CloudStateSample } from "./CloudStateField";
import type { CloudMacroPatch } from "./CloudObservationField";
import { CloudCompositor, supportsOffscreenClouds } from "./CloudCompositor";
import {
  cloudDeckFragmentShader,
  cloudDeckVertexShader,
  cloudVolumeFragmentShader,
  cloudVolumeVertexShader
} from "./CloudShaders";

const CLOUD_COUNT = 28;
const NEAR_FIELD_RADIUS = 16_000;
const DEFAULT_BASE_AGL = 1_500;
const NOISE_SIZE = 64;
const EARTH_RADIUS_METRES = 6_378_137;

const WHITE = new THREE.Color(0xffffff);
const FAIR_SHADOW = new THREE.Color(0xb8c9dc);
const STORM_SHADOW = new THREE.Color(0x303746);

/** A volume's shadow on the ground, in the render-local frame. */
export interface RenderCloudShadow {
  center: THREE.Vector3;
  axisX: THREE.Vector3;
  axisZ: THREE.Vector3;
  halfX: number;
  halfZ: number;
  opacity: number;
}

/** Share of a volume's box its cloud fills, horizontally. */
const SHADOW_FOOTPRINT = 0.8;
/** Direct sun a volume at full opacity blocks; skylight still reaches beneath it. */
const SHADOW_DENSITY = 0.75;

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

/**
 * `steps` is the inline (full-resolution, unaccumulated) march. Offscreen
 * rendering accumulates about five frames, so fewer steps per frame give a
 * cleaner image than the inline count did; `resolution` is its per-axis scale.
 */
export const CLOUD_QUALITY: Record<
  QualityPreset,
  { count: number; steps: number; offscreenSteps: number; resolution: number }
> = {
  low: { count: 8, steps: 18, offscreenSteps: 16, resolution: 0.34 },
  medium: { count: 12, steps: 26, offscreenSteps: 22, resolution: 0.42 },
  high: { count: 18, steps: 32, offscreenSteps: 28, resolution: 0.5 },
  ultra: { count: 24, steps: 44, offscreenSteps: 36, resolution: 0.5 }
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
  /** Goes into the overlay scene: the volumes themselves inline, or the offscreen composite. */
  readonly mesh = new THREE.Group();
  /** Every volume and deck. A child of `mesh` inline; its own render root offscreen. */
  private readonly volumeRoot = new THREE.Group();
  private compositor?: CloudCompositor;
  /** Shared by every offscreen material, so one write per frame reaches them all. */
  private readonly cameraForward = new THREE.Vector3(0, 0, -1);
  private readonly driftDelta = new THREE.Vector3();
  private readonly geometry = new THREE.BoxGeometry(1, 1, 1);
  private readonly shadowPool: RenderCloudShadow[] = [];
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
  private cloudDeckMaterial = this.createDeckMaterial();
  private fogDeckMaterial = this.createDeckMaterial();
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
    this.adaptiveSteps = CLOUD_QUALITY[quality].steps;
    this.adaptiveVolumeCount = CLOUD_QUALITY[quality].count;
    this.mesh.name = "volumetric-cloud-layer";
    // A Group's renderOrder orders its whole subtree after every other
    // transparent overlay object, inline volumes and offscreen composite alike.
    this.mesh.renderOrder = 5;
    this.volumeRoot.name = "volumetric-cloud-volumes";
    this.mesh.add(this.volumeRoot);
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
      this.volumeRoot.add(deck);
    }
    const random = mulberry32(0xc10d5);
    const bandCounts: Record<CloudBand, number> = { low: 0, mid: 0, high: 0 };
    const bandTotals: Record<CloudBand, number> = { low: 14, mid: 7, high: 7 };

    for (let index = 0; index < CLOUD_COUNT; index += 1) {
      // Interleave bands so every quality preset retains low, mid and high
      // structure instead of allocating its whole budget to the lowest deck.
      const band: CloudBand = index % 4 === 1 ? "mid" : index % 4 === 3 ? "high" : "low";
      const material = this.createMaterial(band, false);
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
      this.volumeRoot.add(cloud);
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

  private createMaterial(band: CloudBand, offscreen: boolean): THREE.RawShaderMaterial {
    const profile = CLOUD_PROFILE[band];
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: !offscreen,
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
        uSteps: { value: this.stepsFor(this.quality, offscreen) },
        uFrame: { value: 0 },
        uPhaseForward: { value: profile.phaseForward },
        uPhaseBack: { value: profile.phaseBack },
        uSilverLining: { value: profile.silverLining },
        uBaseDarkening: { value: profile.baseDarkening },
        uErosion: { value: profile.erosion },
        uWarp: { value: 0.14 },
        ...this.offscreenUniforms(offscreen)
      },
      vertexShader: cloudVolumeVertexShader,
      fragmentShader: cloudVolumeFragmentShader
    });
    return this.configureOutput(material, offscreen);
  }

  private createDeckMaterial(offscreen = false): THREE.RawShaderMaterial {
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      transparent: true,
      depthWrite: false,
      depthTest: !offscreen,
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
        uObservationWeight: { value: 0 },
        ...this.offscreenUniforms(offscreen)
      },
      vertexShader: cloudDeckVertexShader,
      fragmentShader: cloudDeckFragmentShader
    });
    return this.configureOutput(material, offscreen);
  }

  private offscreenUniforms(offscreen: boolean): Record<string, THREE.IUniform> {
    if (!offscreen || !this.compositor) return {};
    return {
      uOccluderDepth: { value: this.compositor.occluderDepth },
      uCameraForward: { value: this.cameraForward }
    };
  }

  /** Offscreen materials write premultiplied MRT output; blending must match. */
  private configureOutput(
    material: THREE.RawShaderMaterial,
    offscreen: boolean
  ): THREE.RawShaderMaterial {
    if (!offscreen) return material;
    material.defines = { CLOUD_OFFSCREEN: "" };
    material.blending = THREE.CustomBlending;
    material.blendEquation = THREE.AddEquation;
    material.blendSrc = THREE.OneFactor;
    material.blendDst = THREE.OneMinusSrcAlphaFactor;
    material.blendEquationAlpha = THREE.AddEquation;
    material.blendSrcAlpha = THREE.OneFactor;
    material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    return material;
  }

  private stepsFor(quality: QualityPreset, offscreen: boolean): number {
    return offscreen ? CLOUD_QUALITY[quality].offscreenSteps : CLOUD_QUALITY[quality].steps;
  }

  /**
   * Bind the overlay renderer. Where the context can render float targets the
   * clouds move offscreen (reduced resolution, temporally accumulated) and
   * `mesh` holds only their composite; otherwise they stay inline.
   */
  attachRenderer(renderer: THREE.WebGLRenderer): void {
    if (this.compositor || !supportsOffscreenClouds(renderer)) return;
    this.compositor = new CloudCompositor(renderer);
    this.adaptiveSteps = Math.min(this.adaptiveSteps, this.stepsFor(this.quality, true));
    for (const volume of this.volumes) {
      const replacement = this.createMaterial(volume.band, true);
      replacement.uniforms.uSteps.value = this.adaptiveSteps;
      volume.material.dispose();
      volume.material = replacement;
      volume.mesh.material = replacement;
    }
    for (const [deck, current] of [
      [this.cloudDeck, this.cloudDeckMaterial],
      [this.fogDeck, this.fogDeckMaterial]
    ] as const) {
      const replacement = this.createDeckMaterial(true);
      deck.material = replacement;
      current.dispose();
    }
    this.cloudDeckMaterial = this.cloudDeck.material;
    this.fogDeckMaterial = this.fogDeck.material;
    this.mesh.remove(this.volumeRoot);
    this.mesh.add(this.compositor.compositeMesh);
    this.compositor.setScale(CLOUD_QUALITY[this.quality].resolution);
  }

  /** Opaque overlay geometry (aircraft, traffic) the clouds must stop at. */
  /**
   * The visible cumulus volumes nearest the camera, for their shadows on the
   * ground: render-local centre, horizontal axes and half extents. A volume's
   * noise fills only part of its box, so its footprint is drawn in from the
   * box and its opacity scaled to the sun it actually blocks.
   */
  shadowCasters(cameraPosition: THREE.Vector3, limit: number): readonly RenderCloudShadow[] {
    const visible = this.volumes.filter(
      (volume) => volume.mesh.visible && (volume.material.uniforms.uOpacity.value as number) > 0.02
    );
    visible.sort(
      (a, b) =>
        a.mesh.position.distanceToSquared(cameraPosition) -
        b.mesh.position.distanceToSquared(cameraPosition)
    );
    const count = Math.min(limit, visible.length);
    while (this.shadowPool.length < count) {
      this.shadowPool.push({
        center: new THREE.Vector3(),
        axisX: new THREE.Vector3(),
        axisZ: new THREE.Vector3(),
        halfX: 0,
        halfZ: 0,
        opacity: 0
      });
    }
    for (let index = 0; index < count; index += 1) {
      const mesh = visible[index].mesh;
      const caster = this.shadowPool[index];
      caster.center.copy(mesh.position);
      caster.axisX.set(1, 0, 0).applyQuaternion(mesh.quaternion);
      caster.axisZ.set(0, 0, 1).applyQuaternion(mesh.quaternion);
      caster.halfX = mesh.scale.x * 0.5 * SHADOW_FOOTPRINT;
      caster.halfZ = mesh.scale.z * 0.5 * SHADOW_FOOTPRINT;
      caster.opacity = (visible[index].material.uniforms.uOpacity.value as number) * SHADOW_DENSITY;
    }
    return this.shadowPool.slice(0, count);
  }

  /** The world's look grade; clouds composite through it (the inline fallback stays ungraded). */
  setLook(look: Look): void {
    this.compositor?.setGrade(look.grade);
  }

  setOccluderRoots(roots: () => readonly THREE.Object3D[]): void {
    this.compositor?.setOccluderRoots(roots);
  }

  /**
   * Draw this frame's clouds offscreen, before the overlay pass that
   * composites them. A no-op inline, and free when no cloud is visible.
   */
  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const compositor = this.compositor;
    if (!compositor) return;
    const anyVisible = this.volumeRoot.children.some((child) => child.visible);
    if (!anyVisible) {
      compositor.skip();
      return;
    }
    this.cameraForward.set(0, 0, -1).transformDirection(camera.matrixWorld);
    compositor.render(scene, camera, this.volumeRoot, this.driftDelta);
  }

  /**
   * The floating origin moved the camera by `cameraDelta` in render space.
   * Volumes are placed relative to the camera, so the wind drift absorbs the
   * same delta or the whole field would jump at every rebase.
   */
  rebase(cameraDelta: THREE.Vector3): void {
    this.drift.x += cameraDelta.x;
    this.drift.z += cameraDelta.z;
    this.compositor?.invalidateHistory();
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    const steps = Math.min(
      this.stepsFor(quality, this.compositor !== undefined),
      this.adaptiveSteps
    );
    for (const volume of this.volumes) volume.material.uniforms.uSteps.value = steps;
    this.compositor?.setScale(CLOUD_QUALITY[quality].resolution);
  }

  /** Apply the shared governor; macro decks remain independent and present. */
  setRenderBudget(budget: CivilizationRenderBudget): void {
    const offscreen = this.compositor !== undefined;
    this.adaptiveSteps = Math.max(
      12,
      Math.min(this.stepsFor(this.quality, offscreen), budget.cloudRaymarchSteps)
    );
    this.compositor?.setScale(
      Math.min(CLOUD_QUALITY[this.quality].resolution, budget.cloudResolutionScale)
    );
    this.adaptiveVolumeCount = Math.max(
      4,
      Math.min(
        CLOUD_QUALITY[this.quality].count,
        Math.round(CLOUD_QUALITY[this.quality].count * budget.cloudMesoQuality)
      )
    );
    this.microDetail = Math.max(0.2, Math.min(1, budget.cloudShadowQuality));
    for (const volume of this.volumes) volume.material.uniforms.uSteps.value = this.adaptiveSteps;
  }

  get telemetry(): { raymarchSteps: number; visibleVolumes: number; resolutionScale: number } {
    return {
      raymarchSteps: this.adaptiveSteps,
      visibleVolumes: this.volumes.filter((volume) => volume.mesh.visible).length,
      // Per-axis scale of the cloud target; 1 when the volumes draw inline.
      resolutionScale: this.compositor ? this.compositor.stats.scale : 1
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
    this.driftDelta.set(
      Math.cos(weather.windDirection) * weather.windSpeed * dt,
      0,
      Math.sin(weather.windDirection) * weather.windSpeed * dt
    );
    this.drift.add(this.driftDelta);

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
    this.compositor?.dispose();
    this.mesh.clear();
    this.volumeRoot.clear();
    this.geometry.dispose();
    this.deckGeometry.dispose();
    this.densityTexture.dispose();
    this.observationTexture.dispose();
    this.cloudDeckMaterial.dispose();
    this.fogDeckMaterial.dispose();
    for (const volume of this.volumes) volume.material.dispose();
  }
}
