import {
  Cartesian3,
  PixelDatatype,
  PostProcessStage,
  PostProcessStageComposite,
  PostProcessStageSampleMode,
  type Scene
} from "cesium";
import { NEUTRAL_LOOK, type Look } from "../../game/postfx/LookGrade";
import { bypassBuiltInTonemapping, restoreBuiltInTonemapping } from "../CesiumRendererInternals";
import {
  BLOOM_DOWNSAMPLE_FS,
  BLOOM_PREFILTER_FS,
  BLOOM_UPSAMPLE_FS,
  IMAGE_FINALIZE_FS
} from "./ImagePipelineShaders";

/** Bloom levels below the half-resolution prefilter: 1/4, 1/8, 1/16 and 1/32. */
export const BLOOM_DOWN_LEVELS = 4;
/** Every level carries the light once, so the sum is normalised by their count. */
const BLOOM_LEVEL_COUNT = BLOOM_DOWN_LEVELS + 1;
/** Tent radius in texels of the smaller level. */
const UPSAMPLE_RADIUS = 1;

/** Texture reads per output texel: 13-tap down, 9-tap tent plus the level, finalize with filtered bloom. */
const FETCHES = {
  prefilter: 13,
  downsample: 13,
  upsample: 10,
  finalize: 1,
  finalizeBloom: 4
} as const;

/**
 * Texture reads the pipeline makes per frame at `width` x `height`, counted
 * from its stage layout; Cesium's own tone stage reads `width * height`.
 */
export function imagePipelineFetchesPerFrame(
  width: number,
  height: number,
  bloom: boolean
): number {
  const pixels = width * height;
  let fetches = pixels * FETCHES.finalize;
  if (!bloom) return fetches;
  fetches += pixels * FETCHES.finalizeBloom;
  // Level 0 is the half-resolution prefilter; levels 1..N are downsamples.
  for (let level = 0; level <= BLOOM_DOWN_LEVELS; level += 1) {
    const texels = pixels / 4 ** (level + 1);
    fetches += texels * (level === 0 ? FETCHES.prefilter : FETCHES.downsample);
    if (level < BLOOM_DOWN_LEVELS) fetches += texels * FETCHES.upsample;
  }
  return fetches;
}

export interface ImagePipelineTelemetry {
  /** The game's chain runs in place of Cesium's tone stage. */
  active: boolean;
  bloom: boolean;
  bloomIntensity: number;
  saturation: number;
  contrast: number;
  purkinje: number;
  /** Times Cesium's tone stage had to be bypassed again (it is replaced when `tonemapper` is set). */
  rebypassed: number;
}

interface PipelineVariant {
  root: PostProcessStage | PostProcessStageComposite;
  finalize: PostProcessStage;
  prefilter?: PostProcessStage;
}

/**
 * The world's image pipeline: HDR bloom, Cesium's tone curve and the look
 * grade, in place of Cesium's own tone stage.
 *
 * Cesium tone-maps before any added stage runs, so an added stage only ever
 * sees display colour, and bloom on display colour cannot tell a street lamp
 * from white paint. With Cesium's stage bypassed, this chain receives scene
 * radiance: light above the threshold blooms through a half-float mip chain,
 * then the finalize stage applies exposure, the same PBR Neutral curve and
 * gamma Cesium would have, and the grade. A neutral look reproduces Cesium's
 * output exactly.
 *
 * Both variants, with and without bloom, are added once at construction and
 * switched by enabling one, so the chain stays ahead of stages added later
 * (exhaust heat shimmer expects display colour).
 */
export class CesiumImagePipeline {
  readonly telemetry: ImagePipelineTelemetry = {
    active: false,
    bloom: false,
    bloomIntensity: 0,
    saturation: 1,
    contrast: 1,
    purkinje: 0,
    rebypassed: 0
  };
  private readonly variants: { bloom?: PipelineVariant; plain?: PipelineVariant } = {};
  private readonly grade = new Cartesian3(1, 1, 0);
  private readonly removePreUpdate: () => void;
  private bloomWanted: boolean;
  private look: Look = NEUTRAL_LOOK;
  private destroyed = false;

  constructor(
    private readonly scene: Scene,
    options: { bloom: boolean }
  ) {
    this.bloomWanted = options.bloom;
    if (scene.highDynamicRangeSupported) {
      this.variants.bloom = this.createVariant(true);
      this.variants.plain = this.createVariant(false);
      scene.postProcessStages.add(this.variants.bloom.root);
      scene.postProcessStages.add(this.variants.plain.root);
    }
    this.removePreUpdate = scene.preUpdate.addEventListener(() => this.beforeFrame());
    this.beforeFrame();
  }

  /** Bloom costs a half-resolution pass and a few small ones; quality may decline it. */
  setBloom(enabled: boolean): void {
    this.bloomWanted = enabled;
  }

  setLook(look: Look): void {
    this.look = look;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.removePreUpdate();
    const stages = this.scene.postProcessStages;
    for (const variant of [this.variants.bloom, this.variants.plain]) {
      if (variant && stages.contains(variant.root)) stages.remove(variant.root);
    }
    restoreBuiltInTonemapping(stages);
    this.telemetry.active = false;
  }

  private createVariant(bloom: boolean): PipelineVariant {
    const suffix = bloom ? "bloom" : "plain";
    const finalizeUniforms: Record<string, unknown> = {
      bloomIntensity: 0,
      exposure: 1,
      grade: this.grade
    };
    if (!bloom) {
      const finalize = new PostProcessStage({
        name: `jl_finalize_${suffix}`,
        fragmentShader: IMAGE_FINALIZE_FS,
        uniforms: finalizeUniforms
      });
      return { root: finalize, finalize };
    }
    const halfFloat = PixelDatatype.HALF_FLOAT;
    const linear = PostProcessStageSampleMode.LINEAR;
    const prefilter = new PostProcessStage({
      name: "jl_bloom_prefilter",
      fragmentShader: BLOOM_PREFILTER_FS,
      textureScale: 0.5,
      pixelDatatype: halfFloat,
      sampleMode: linear,
      uniforms: { threshold: 1, knee: 0.5 }
    });
    const levels: PostProcessStage[] = [prefilter];
    for (let level = 1; level <= BLOOM_DOWN_LEVELS; level += 1) {
      levels.push(
        new PostProcessStage({
          name: `jl_bloom_down${level}`,
          fragmentShader: BLOOM_DOWNSAMPLE_FS,
          textureScale: 0.5 / 2 ** level,
          pixelDatatype: halfFloat,
          sampleMode: linear
        })
      );
    }
    // Back up the chain: each step tents the smaller result and adds the
    // level's own downsample, ending at half resolution.
    const upsamples: PostProcessStage[] = [];
    for (let level = BLOOM_DOWN_LEVELS - 1; level >= 0; level -= 1) {
      upsamples.push(
        new PostProcessStage({
          name: `jl_bloom_up${level}`,
          fragmentShader: BLOOM_UPSAMPLE_FS,
          textureScale: 0.5 / 2 ** level,
          pixelDatatype: halfFloat,
          sampleMode: linear,
          uniforms: { levelTexture: levels[level].name, radius: UPSAMPLE_RADIUS }
        })
      );
    }
    const chain = new PostProcessStageComposite({
      name: "jl_bloom",
      stages: [...levels, ...upsamples]
    });
    const finalize = new PostProcessStage({
      name: `jl_finalize_${suffix}`,
      fragmentShader: `#define JL_BLOOM\n${IMAGE_FINALIZE_FS}`,
      uniforms: { ...finalizeUniforms, bloomTexture: chain.name }
    });
    // Both stages read the scene radiance; finalize also reads the chain's result.
    const root = new PostProcessStageComposite({
      name: "jl_image",
      stages: [chain, finalize],
      inputPreviousStageTexture: false
    });
    return { root, finalize, prefilter };
  }

  private beforeFrame(): void {
    const { bloom, plain } = this.variants;
    if (!bloom || !plain) return;
    const stages = this.scene.postProcessStages;
    // Without HDR there is no radiance to work on: Cesium renders display colour.
    const active = this.scene.highDynamicRange;
    if (active) {
      if (bypassBuiltInTonemapping(stages) && this.telemetry.active) this.telemetry.rebypassed += 1;
    } else {
      restoreBuiltInTonemapping(stages);
    }
    const bloomOn = active && this.bloomWanted && this.look.bloom.intensity > 0;
    bloom.root.enabled = bloomOn;
    plain.root.enabled = active && !bloomOn;

    const { grade, bloom: bloomLook } = this.look;
    this.grade.x = grade.saturation;
    this.grade.y = grade.contrast;
    this.grade.z = grade.purkinje;
    const variant = bloomOn ? bloom : plain;
    variant.finalize.uniforms.bloomIntensity = bloomOn
      ? bloomLook.intensity / BLOOM_LEVEL_COUNT
      : 0;
    if (variant.prefilter) {
      variant.prefilter.uniforms.threshold = bloomLook.threshold;
      variant.prefilter.uniforms.knee = bloomLook.knee;
    }

    const telemetry = this.telemetry;
    telemetry.active = active;
    telemetry.bloom = bloomOn;
    telemetry.bloomIntensity = bloomOn ? bloomLook.intensity : 0;
    telemetry.saturation = grade.saturation;
    telemetry.contrast = grade.contrast;
    telemetry.purkinje = grade.purkinje;
  }
}
