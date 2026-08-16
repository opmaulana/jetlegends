import * as THREE from "three";
import type { GameSettings } from "./store";

export class Renderer {
  readonly renderer: THREE.WebGLRenderer;
  /** Ceiling on device pixels, from the quality preset. */
  private pixelRatioCap = 2;
  /** 0.6..1 multiplier the adaptive governor applies on top of the cap. */
  private renderScale = 1;
  private lastRenderScaleChangeMs = Number.NEGATIVE_INFINITY;
  /** Shadow silhouettes have their own 60 Hz budget at any display refresh. */
  private shadowElapsed = 1;
  private shadowsEnabled = true;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, settings: GameSettings) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      // The Cesium globe renders on a canvas behind this one, so this layer
      // must composite over it rather than paint its own opaque sky.
      alpha: true,
      powerPreference: "high-performance"
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // ACES filmic tone mapping gives a filmic, photographic rolloff in the
    // highlights. When the post-processing pipeline is active its OutputPass
    // re-applies tone mapping, so we keep this as the direct-render path's map.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    // Fully transparent clear: Cesium's terrain, imagery and sky are what fill
    // the frame. A non-zero alpha here would fog the globe with a flat blue.
    this.renderer.setClearColor(0x000000, 0);
    // Reuse the previous shadow texture between its 60 Hz updates. Aircraft
    // motion remains smooth while avoiding a second full shadow pass every rAF.
    this.renderer.shadowMap.autoUpdate = false;
    this.applySettings(settings);
    this.resize();
  }

  applySettings(settings: GameSettings): void {
    this.pixelRatioCap = settings.pixelRatioCap;
    this.applyPixelRatio();
    this.shadowsEnabled = settings.shadows;
    this.renderer.shadowMap.enabled = settings.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.needsUpdate = settings.shadows;
    this.shadowElapsed = 1;
  }

  /** Request at most one detailed aircraft shadow render per 1/60 second. */
  scheduleShadowUpdate(dt: number, active: boolean): void {
    if (!this.shadowsEnabled || !active) {
      this.renderer.shadowMap.needsUpdate = false;
      return;
    }
    this.shadowElapsed += Math.min(0.1, Math.max(0, dt));
    if (this.shadowElapsed >= 1 / 60) {
      this.shadowElapsed %= 1 / 60;
      this.renderer.shadowMap.needsUpdate = true;
    }
  }

  /**
   * Set the adaptive render scale. Cheap to call every frame — the underlying
   * `setPixelRatio` reallocates the drawing buffer, so it is only touched when
   * the value actually moves.
   */
  setRenderScale(scale: number): boolean {
    const next = Math.round(Math.max(0.5, Math.min(1, scale)) * 20) / 20;
    if (Math.abs(next - this.renderScale) < 0.025) return false;
    const now = performance.now();
    if (now - this.lastRenderScaleChangeMs < 2_000) return false;
    this.renderScale = next;
    this.lastRenderScaleChangeMs = now;
    this.applyPixelRatio();
    this.resize();
    return true;
  }

  /** Device pixels per CSS pixel currently in use. */
  get effectivePixelRatio(): number {
    return this.renderer.getPixelRatio();
  }

  private applyPixelRatio(): void {
    const device = window.devicePixelRatio || 1;
    this.renderer.setPixelRatio(Math.min(device, this.pixelRatioCap) * this.renderScale);
  }

  resize(): void {
    const parent = this.renderer.domElement.parentElement;
    const width = parent?.clientWidth ?? window.innerWidth;
    const height = parent?.clientHeight ?? window.innerHeight;
    this.renderer.setSize(width, height, false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.renderer.dispose();
    // Hand the GPU context back immediately instead of waiting for GC. Browsers
    // cap live WebGL contexts (~16), and repeated HMR reloads would otherwise
    // exhaust that budget and start killing older contexts.
    this.renderer.forceContextLoss();
  }
}
