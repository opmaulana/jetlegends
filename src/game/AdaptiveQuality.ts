import { TARGET_FPS } from "../utils/constants";

/**
 * Target frame time, milliseconds. This engine is tuned for a 120 Hz display.
 *
 * The governor works in frame *time*, not frame rate. Frame rate is a
 * reciprocal, so averaging it weights fast frames far too heavily and a run of
 * 15 ms frames punctuated by a 60 ms hitch reads as a comfortable 55 fps — the
 * hitch you actually feel disappears into the average.
 */
const TARGET_MS = 1000 / TARGET_FPS;

/**
 * Frame time we act on. Sitting exactly at 16.67 means missing vsync regularly,
 * so the governor aims for a little headroom before it declares things fine.
 */
const RELAX_MS = TARGET_MS * 0.82;
const STRESS_MS = TARGET_MS * 1.04;

/**
 * Render scale bounds. Below 0.5 the image is soft enough that the frame rate
 * is no longer the thing hurting the experience, so the governor stops there
 * and lets other levers (shadows, post) take over.
 */
const MIN_SCALE = 0.5;

/** Seconds of sustained evidence before a step, and the cooldown after one. */
const EVIDENCE_SECONDS = 0.4;
const COOLDOWN_SECONDS = 0.8;

/** How far one step moves the render scale. */
const STEP_DOWN = 0.1;
const STEP_UP = 0.04;

/**
 * Keeps the frame inside its budget by trading resolution for time.
 *
 * Resolution is the right first lever for this renderer: it is the only one
 * that is continuous, instantly reversible, and scales the cost of every
 * fragment-bound stage at once — terrain shading, the bloom chain, SMAA and the
 * vignette all shrink together. Dropping shadows or post-processing is a visible
 * cliff; a few percent of resolution is not.
 *
 * The asymmetry is deliberate. It gives back resolution three times slower than
 * it takes it, because a stutter is far more noticeable than a slightly soft
 * frame, and because climbing back too eagerly produces a pump: raise scale,
 * miss the budget, drop it, repeat, once a second, forever.
 */
export class AdaptiveQuality {
  private scale: number;
  private maxScale: number;
  /** Median-tracking accumulator over the current evidence window. */
  private windowSeconds = 0;
  private windowFrames = 0;
  private windowMs = 0;
  private cooldown = 0;

  constructor(maxScale: number) {
    this.maxScale = Math.max(MIN_SCALE, maxScale);
    this.scale = this.maxScale;
  }

  /** Current multiplier to apply to the device pixel ratio, MIN_SCALE..max. */
  get renderScale(): number {
    return this.scale;
  }

  /**
   * Raise or lower the ceiling — the user changing the quality preset. The
   * current scale is pulled inside the new bound immediately rather than being
   * left to converge, so the setting takes effect on the next frame.
   */
  setCeiling(maxScale: number): void {
    const bounded = Math.max(MIN_SCALE, maxScale);
    this.maxScale = bounded;
    this.scale = Math.min(this.scale, bounded);
    this.reset();
  }

  /** Forget accumulated evidence — after a teleport, a resize, or a stall. */
  reset(): void {
    this.windowSeconds = 0;
    this.windowFrames = 0;
    this.windowMs = 0;
    this.cooldown = COOLDOWN_SECONDS;
  }

  /**
   * Feed one frame. Returns the render scale to use, which only ever changes
   * on a step so the caller can compare against the previous value cheaply.
   */
  update(dt: number): number {
    // A frame long enough to be a tab switch, a GC pause or a shader compile is
    // evidence about the browser, not about the render load. Folding it in
    // would drag the scale down over something a lower resolution cannot fix.
    const frameMs = dt * 1000;
    if (frameMs > 250) {
      this.reset();
      return this.scale;
    }

    this.windowSeconds += dt;
    this.windowFrames += 1;
    this.windowMs += frameMs;
    if (this.cooldown > 0) this.cooldown -= dt;

    if (this.windowSeconds < EVIDENCE_SECONDS) return this.scale;

    const averageMs = this.windowMs / Math.max(1, this.windowFrames);
    this.windowSeconds = 0;
    this.windowFrames = 0;
    this.windowMs = 0;

    if (this.cooldown > 0) return this.scale;

    if (averageMs > STRESS_MS && this.scale > MIN_SCALE) {
      this.scale = Math.max(MIN_SCALE, this.scale - STEP_DOWN);
      this.cooldown = COOLDOWN_SECONDS;
    } else if (averageMs < RELAX_MS && this.scale < this.maxScale) {
      this.scale = Math.min(this.maxScale, this.scale + STEP_UP);
      this.cooldown = COOLDOWN_SECONDS;
    }
    return this.scale;
  }
}
