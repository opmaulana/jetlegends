import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { SMAAPass } from "three/examples/jsm/postprocessing/SMAAPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import type { QualityPreset } from "./store";
import { VignetteShader } from "./postfx/VignetteShader";

/**
 * Quality tier → post-processing decision. `low` renders directly (no
 * composer); `medium` adds bloom + AA + vignette; `high`/`ultra` add stronger
 * bloom thresholds and full-size render targets.
 */
interface PipelineConfig {
  enabled: boolean;
  bloom: boolean;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  antialias: boolean;
}

function configForPreset(preset: QualityPreset): PipelineConfig {
  switch (preset) {
    case "low":
      return { enabled: false, bloom: false, bloomStrength: 0, bloomRadius: 0, bloomThreshold: 0, antialias: false };
    // Thresholds sit near 1.0 on purpose: the composer renders in half-float
    // HDR, so only genuinely bright things (sun glint, afterburner, lightning)
    // exceed it. The old sub-0.8 thresholds bloomed ordinary lit terrain, which
    // is what made the whole world look bleached and glowy.
    case "medium":
      return { enabled: true, bloom: true, bloomStrength: 0.18, bloomRadius: 0.5, bloomThreshold: 1.05, antialias: true };
    case "high":
      return { enabled: true, bloom: true, bloomStrength: 0.22, bloomRadius: 0.6, bloomThreshold: 1.0, antialias: true };
    case "ultra":
    default:
      return { enabled: true, bloom: true, bloomStrength: 0.28, bloomRadius: 0.66, bloomThreshold: 0.95, antialias: true };
  }
}

/**
 * Owns the EffectComposer and exposes a single `render()` that the game loop
 * calls instead of `renderer.render()`. When disabled (low quality / fallback),
 * it transparently falls back to a direct render so the rest of the engine
 * never branches on rendering mode.
 */
export class RenderPipeline {
  private composer: EffectComposer | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private vignettePass: ShaderPass | null = null;
  private renderPass: RenderPass | null = null;
  private smaaPass: SMAAPass | null = null;
  private outputPass: OutputPass | null = null;
  private config: PipelineConfig;
  private width = 1;
  private height = 1;
  /** 0..1 — pushed up by the physics layer during high G-load / damage. */
  redout = 0;
  /**
   * Set when another renderer (Cesium) draws the world on a canvas behind this
   * one, so this pass must composite rather than own the frame.
   */
  private compositing = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    preset: QualityPreset
  ) {
    this.config = configForPreset(preset);
  }

  /** (Re)build the composer for the current quality + scene/camera. */
  attach(scene: THREE.Scene, camera: THREE.Camera): void {
    this.disposeComposer();
    if (!this.config.enabled) return;

    this.composer = new EffectComposer(this.renderer);
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    if (this.config.bloom && !this.compositing) {
      this.bloomPass = new UnrealBloomPass(
        new THREE.Vector2(this.width, this.height),
        this.config.bloomStrength,
        this.config.bloomRadius,
        this.config.bloomThreshold
      );
      this.preserveAlpha(this.bloomPass);
      this.composer.addPass(this.bloomPass);
    }

    this.vignettePass = new ShaderPass(VignetteShader);
    this.vignettePass.uniforms.intensity.value = 0.5;
    this.composer.addPass(this.vignettePass);

    if (this.config.antialias) {
      this.smaaPass = new SMAAPass(this.width * this.pixelRatio(), this.height * this.pixelRatio());
      this.composer.addPass(this.smaaPass);
    }

    this.outputPass = new OutputPass();
    this.composer.addPass(this.outputPass);
    this.composer.setSize(this.width, this.height);
    this.composer.setPixelRatio(this.pixelRatio());
  }

  /**
   * Declare that this pass composites over an external renderer, and rebuild.
   *
   * Bloom is dropped in this mode. `UnrealBloomPass` blends its result with
   * `AdditiveBlending`, whose alpha equation saturates the frame to opaque and
   * hides the Cesium globe behind it; custom blend factors on `blendMaterial`
   * were not enough to keep destination alpha intact. It is also the wrong
   * effect here — with the sky owned by Cesium, this layer holds only the
   * aircraft and effects, so bloom would spread them against black rather than
   * against the sky. Cesium runs its own HDR pass over the world, and any
   * glare on the aircraft belongs in `scene.postProcessStages` alongside it.
   */
  setCompositing(compositing: boolean, scene: THREE.Scene, camera: THREE.Camera): void {
    if (this.compositing === compositing) return;
    this.compositing = compositing;
    this.attach(scene, camera);
  }

  /** Swap quality preset; the composer is rebuilt on the next `attach`. */
  applyPreset(preset: QualityPreset): void {
    this.config = configForPreset(preset);
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.composer?.setPixelRatio(this.pixelRatio());
    this.composer?.setSize(this.width, this.height);
    if (this.smaaPass) {
      // SMAA needs device-pixel dims
      this.smaaPass.setSize(this.width * this.pixelRatio(), this.height * this.pixelRatio());
    }
  }

  /** Render the frame. Falls back to direct render when the composer is off. */
  render(scene: THREE.Scene, camera: THREE.Camera): void {
    let redout = 0;
    if (this.vignettePass) {
      // Smoothly drive the redout toward the latest physics value
      redout = THREE.MathUtils.lerp(
        this.vignettePass.uniforms.redout.value as number,
        this.redout,
        0.12
      );
      this.vignettePass.uniforms.redout.value = redout;
    }
    if (this.composer && !this.canBypassComposer(redout)) {
      this.composer.render();
    } else {
      this.renderer.render(scene, camera);
    }
  }

  /**
   * Whether this frame can skip the composer and draw straight to the canvas.
   *
   * While compositing, this layer is transparent everywhere except the aircraft
   * and its effects — Cesium draws the world, the sky and the terrain on the
   * canvas behind. The composer nonetheless ran a render pass, a vignette, SMAA
   * (three passes of its own) and an output pass over the *whole* framebuffer
   * every frame, at device resolution, to shade a few thousand aircraft pixels.
   *
   * None of it earned its cost here. The vignette and SMAA only ever touched
   * texels this layer had actually written, so the vignette darkened nothing
   * (transparent texels are already black) and antialiasing the jet's silhouette
   * is something the context's own MSAA does for free on the direct path —
   * `Renderer` requests `antialias: true`, which applies to the default
   * framebuffer that a direct render targets.
   *
   * The redout tint is the one pass with a visible result, so a frame under
   * G-load or damage still goes through the composer.
   */
  private canBypassComposer(redout: number): boolean {
    return this.compositing && redout < 0.004;
  }

  /**
   * Stop `UnrealBloomPass` from forcing the frame opaque.
   *
   * Its composite step blends the blurred bloom over the input with
   * `AdditiveBlending`, whose alpha equation is `srcA * srcA + dstA`. The bloom
   * texture is opaque, so alpha saturates to 1 across the whole frame — which,
   * now that the Cesium globe renders on a canvas *behind* this one, painted a
   * black rectangle over the entire planet.
   *
   * Custom blending keeps the RGB maths identical to additive (SrcAlpha, One)
   * while leaving destination alpha alone (Zero, One), so transparent regions
   * stay transparent and the globe shows through.
   */
  private preserveAlpha(bloomPass: UnrealBloomPass): void {
    const material = bloomPass.blendMaterial;
    material.blending = THREE.CustomBlending;
    material.blendEquation = THREE.AddEquation;
    material.blendSrc = THREE.SrcAlphaFactor;
    material.blendDst = THREE.OneFactor;
    material.blendEquationAlpha = THREE.AddEquation;
    material.blendSrcAlpha = THREE.ZeroFactor;
    material.blendDstAlpha = THREE.OneFactor;
    material.needsUpdate = true;
  }

  private pixelRatio(): number {
    return this.renderer.getPixelRatio();
  }

  private disposeComposer(): void {
    this.composer?.dispose();
    this.composer = null;
    this.bloomPass?.dispose();
    this.bloomPass = null;
    this.vignettePass?.dispose();
    this.vignettePass = null;
    this.renderPass = null;
    this.smaaPass?.dispose();
    this.smaaPass = null;
    this.outputPass?.dispose();
    this.outputPass = null;
  }

  dispose(): void {
    this.disposeComposer();
  }
}
