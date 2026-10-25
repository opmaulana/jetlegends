/**
 * Analytic GPU work model for the passes the CPU harness cannot execute.
 *
 * Every count here is derived from the shipped configuration (pass lists,
 * render-target formats, step counts) and is exact for that configuration.
 * Only the throughput constants turn counts into milliseconds, and they are
 * deliberately generous to the game: a current upper-midrange desktop GPU
 * (RTX 4070 / RX 7800 class). A slower GPU only makes every conclusion worse.
 */

export const GPU_ASSUMPTIONS = {
  /** Effective fragments/s for a short shader with one texture read and blending. */
  classificationFragmentsPerSecond: 40e9,
  /** Effective trilinear 3D-texture fetches/s from a cache-resident 64^3 RGBA8 volume. */
  volumeFetchesPerSecond: 160e9,
  /** Sustained DRAM bandwidth, bytes/s. */
  bandwidthBytesPerSecond: 450e9
} as const;

export interface Display {
  label: string;
  cssWidth: number;
  cssHeight: number;
  devicePixelRatio: number;
}

export const DISPLAYS: readonly Display[] = [
  { label: "1440p (DPR 1)", cssWidth: 2560, cssHeight: 1440, devicePixelRatio: 1 },
  { label: "4K (DPR 1.5, OS 150% scaling)", cssWidth: 2560, cssHeight: 1440, devicePixelRatio: 1.5 }
];

/** Ultra caps the Three canvas at DPR 2; Cesium follows window.devicePixelRatio. */
export function devicePixels(display: Display, cap = 2): number {
  const ratio = Math.min(display.devicePixelRatio, cap);
  return Math.round(display.cssWidth * ratio) * Math.round(display.cssHeight * ratio);
}

export function msForFragments(fragments: number): number {
  return (fragments / GPU_ASSUMPTIONS.classificationFragmentsPerSecond) * 1000;
}

/**
 * CloudLayer at Ultra: 24 box volumes, 44 steps. Each step samples the
 * density twice (warp + shape); a step inside cloud adds two sun probes
 * (four more samples). `denseFraction` is the share of steps inside cloud.
 */
export function cloudWork(
  display: Display,
  coveredFraction: number,
  meanOverlappingVolumes: number,
  denseFraction: number,
  steps = 44
): { fetchesPerFrame: number; ms: number } {
  const pixels = devicePixels(display);
  const fetchesPerPixelPerVolume = steps * (2 + 4 * denseFraction);
  const fetchesPerFrame = pixels * coveredFraction * meanOverlappingVolumes * fetchesPerPixelPerVolume;
  return { fetchesPerFrame, ms: (fetchesPerFrame / GPU_ASSUMPTIONS.volumeFetchesPerSecond) * 1000 };
}

/**
 * DRAM traffic of the Three.js overlay per frame at Ultra (RenderPipeline):
 * RenderPass -> UnrealBloom (half-res bright pass, 5 mips x 2 separable blurs,
 * composite) -> vignette -> SMAA (edges, weights, blend) -> OutputPass, on
 * RGBA16F composer targets except SMAA's RGBA8 intermediates, plus the 4x MSAA
 * default framebuffer requested by `antialias: true` and the browser's alpha
 * composite of this canvas over Cesium's. Streaming accounting: each pass
 * reads each input once and writes once (filter taps hit the texture cache).
 */
export function overlayPostWork(display: Display): {
  fullScreenPasses: number;
  bytesPerFrame: number;
  ms: number;
} {
  const pixels = devicePixels(display);
  const rgba16 = 8;
  const rgba8 = 4;
  let bytes = 0;
  let passes = 0;
  const pass = (pixelFraction: number, readBytes: number, writeBytes: number) => {
    bytes += pixels * pixelFraction * (readBytes + writeBytes);
    passes += pixelFraction;
  };
  pass(1, 0, rgba16 + 4); // RenderPass colour + depth into the composer target
  pass(0.25, rgba16 * 4, rgba16); // bloom bright pass reads full res, writes half
  for (let mip = 0; mip < 5; mip += 1) {
    const fraction = 0.25 / 4 ** mip;
    pass(fraction, rgba16, rgba16); // horizontal separable blur
    pass(fraction, rgba16, rgba16); // vertical separable blur
  }
  pass(1, rgba16 + rgba16 * 0.34, rgba16); // bloom composite: scene + all mips
  pass(1, rgba16, rgba16); // vignette
  pass(1, rgba16, rgba8); // SMAA edges
  pass(1, rgba8, rgba8); // SMAA weights
  pass(1, rgba16 + rgba8, rgba16); // SMAA blend
  pass(1, rgba16, rgba8 * 4 + rgba8); // OutputPass into 4x MSAA, then resolve
  pass(1, rgba8 * 2, rgba8); // compositor: alpha-blend this canvas over Cesium's
  return {
    fullScreenPasses: passes,
    bytesPerFrame: bytes,
    ms: (bytes / GPU_ASSUMPTIONS.bandwidthBytesPerSecond) * 1000
  };
}

/** Budget per frame for a refresh-rate target. */
export function frameBudgetMs(hz: number): number {
  return 1000 / hz;
}
