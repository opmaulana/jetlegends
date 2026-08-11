import { Color, ImageryLayer, IonImageryProvider } from "cesium";
import type { CesiumWorldSource } from "./CesiumWorldSource";

/**
 * The planet's imagery stack.
 *
 * ## One Earth, not two maps
 *
 * The tempting design is a day map and a night map that swap at sunset. It is
 * wrong, and it looks wrong: the planet's texture changes dataset at the
 * terminator, so coastlines shift, terrain contrast jumps, and the whole globe
 * visibly re-skins itself once per orbit.
 *
 * There is one Earth. Sentinel-2 *is* the planet — land, desert, forest,
 * agriculture, coastline, snow — and it stays there through local midnight.
 * What changes at night is not the dataset but the lighting: Cesium's own globe
 * lighting physically darkens Sentinel as the sun sets, and a second, thin layer
 * adds the light humans emit into that darkness.
 *
 * ```
 *   Cesium World Terrain     geometry · normals · water mask
 *            ↓
 *   Sentinel-2  (3954)       THE EARTH — always, day and night
 *            ↓
 *   local detail             Cesium or Google, where close enough to matter
 *            ↓
 *   Earth at Night (3812)    human light emission, night side, every altitude
 * ```
 *
 * The ordering is load-bearing, and night is on **top**. Putting it beneath the
 * detail layer meant a descent buried it and the ground reverted to what the
 * imagery really is — daytime satellite. Night is a lighting condition, not a
 * zoom level, so it stays above everything and is *faded* with ground
 * resolution instead of covered: full strength from orbit, a luminous wash on
 * the runway. See `earthAtNightAlphaFor` and `IMAGERY_ORDER`.
 *
 * ## Natural Earth II is deliberately absent
 *
 * Asset 3813 is not a fallback, not a night base, not a transition layer. It is
 * simply not part of this design, and a test asserts it never enters the plan.
 */

/** Sentinel-2 global imagery. The Earth itself. */
export const SENTINEL2_ION_ASSET_ID = 3954;

/** NASA Black Marble / Earth at Night. Human light emission only. */
export const EARTH_AT_NIGHT_ION_ASSET_ID = 3812;

/**
 * Natural Earth II — explicitly excluded.
 *
 * Named here for exactly one reason: so the exclusion can be asserted against a
 * constant rather than a magic number buried in a test.
 */
export const NATURAL_EARTH_II_ION_ASSET_ID = 3813;

/**
 * Where a layer sits in the stack. Lower renders first, higher paints over.
 *
 * ## Why night sits on top, above local detail
 *
 * The earlier ordering put Earth at Night beneath local detail, so descending
 * toward an airport buried the night layer and the ground reverted to what it
 * really is — *daytime* satellite imagery. Flying at 2 a.m. over a city that
 * looks like noon is a worse failure than the one that ordering was avoiding.
 *
 * Night is a lighting condition, not a zoom level. It therefore stays on top at
 * every altitude, and the smearing problem is solved by *fading* it instead of
 * *covering* it — see `earthAtNightAlphaFor`. Black Marble is roughly 500 m per
 * pixel, so at runway scale it must contribute a luminous wash rather than a
 * magnified texture.
 *
 * Cesium orders by insertion index, so these are the indices the layers are
 * added at — expressed as a named scale so the intent survives someone adding a
 * fourth layer later.
 */
export const IMAGERY_ORDER = {
  sentinel: 0,
  localDetail: 1,
  earthAtNight: 2
} as const;

/**
 * Earth-at-Night appearance.
 *
 * Every value here is a *development starting point*, tuned visually rather than
 * derived. They are grouped in one struct so a tuning session changes data, not
 * code, and so the telemetry panel can display exactly what is in force.
 */
export interface EarthAtNightSettings {
  enabled: boolean;
  assetId: number;
  /**
   * Contribution on the sunlit side. **Zero, and it must stay zero.**
   *
   * This is what makes a single orbital frame able to show daylight, terminator
   * and city lights at once: Cesium already knows which side of the planet the
   * sun is on, so the layer is masked by real illumination geometry rather than
   * by a global "is it night for the player" boolean — which would be wrong for
   * every camera that can see more than one time zone.
   */
  dayAlpha: number;
  /** Contribution on the dark side. */
  nightAlpha: number;
  brightness: number;
  contrast: number;
  gamma: number;
  saturation: number;
  /**
   * Key the near-black background out so Sentinel survives underneath.
   *
   * Black Marble is mostly black, and blending it over Sentinel at any
   * meaningful alpha would flatten the planet's geography into a black card
   * with dots on it. Keying the background to transparent keeps the *lights*
   * and discards the *paper*.
   */
  colorKeyEnabled: boolean;
  /**
   * How close to black counts as background.
   *
   * Too low and the background survives as a grey wash; too high and dim
   * settlements are keyed away with it, which is the more damaging error —
   * small towns are most of what makes the night side read as inhabited.
   */
  colorKeyThreshold: number;
  /**
   * Fraction of `nightAlpha` retained at ground level, 0..1.
   *
   * Never 0: at night the world must stay night at every altitude. Kept low
   * because the dataset is far too coarse to magnify — this is a wash, not a
   * texture.
   */
  lowAltitudeFloor: number;
}

export const DEFAULT_EARTH_AT_NIGHT: EarthAtNightSettings = {
  enabled: true,
  assetId: EARTH_AT_NIGHT_ION_ASSET_ID,
  dayAlpha: 0,
  nightAlpha: 0.7,
  brightness: 0.95,
  contrast: 1.45,
  gamma: 0.95,
  saturation: 0.85,
  colorKeyEnabled: true,
  colorKeyThreshold: 0.05,
  lowAltitudeFloor: 0.22
};

/** Which global imagery a world source uses. */
export interface PlanetImageryPlan {
  /** Sentinel-2 as layer zero. */
  sentinel: boolean;
  /** Earth at Night immediately above it. */
  earthAtNight: boolean;
  /** A local high-resolution layer may be added above both. */
  localDetail: boolean;
  /** Asset ids this plan is permitted to request. */
  assetIds: readonly number[];
}

/**
 * The imagery plan for a world source.
 *
 * Photorealistic gets none of it: Google's 3D tiles carry their own geometry and
 * colour, so a Sentinel globe behind them is a second Earth nobody can see,
 * paid for in bandwidth and depth conflicts.
 */
export function planetImageryPlan(source: CesiumWorldSource): PlanetImageryPlan {
  if (source === "google-photorealistic") {
    return { sentinel: false, earthAtNight: false, localDetail: false, assetIds: [] };
  }
  return {
    sentinel: true,
    earthAtNight: true,
    // Both globe modes need local detail, not just Hybrid. Sentinel stops at
    // ~19 m/px; without something above it the ground below that is blank.
    // Hybrid's detail is Google 2D, standard's is Cesium World Imagery.
    localDetail: true,
    assetIds: [SENTINEL2_ION_ASSET_ID, EARTH_AT_NIGHT_ION_ASSET_ID]
  };
}

/**
 * Apply appearance to an Earth-at-Night layer.
 *
 * Separated from construction so that a tuning change is a per-frame property
 * write rather than a provider rebuild — see `PART 60`: time of day must never
 * cause a provider to be recreated.
 */
export function applyEarthAtNightSettings(
  layer: ImageryLayer,
  settings: EarthAtNightSettings
): void {
  layer.show = settings.enabled;
  layer.dayAlpha = settings.dayAlpha;
  layer.nightAlpha = settings.nightAlpha;
  layer.brightness = settings.brightness;
  layer.contrast = settings.contrast;
  layer.gamma = settings.gamma;
  layer.saturation = settings.saturation;
  // `colorToAlpha` keys a colour toward transparency; null disables it.
  // Cesium types `colorToAlpha` as non-optional but treats undefined as "no
  // keying", which is the only way to turn it off once set.
  layer.colorToAlpha = (settings.colorKeyEnabled
    ? Color.BLACK.clone()
    : undefined) as Color;
  layer.colorToAlphaThreshold = settings.colorKeyThreshold;
}

/**
 * Build the Sentinel-2 base layer.
 *
 * Thrown errors are the caller's to handle — a Sentinel failure is serious
 * enough that silently substituting something else would hide it, and the one
 * substitution that must never happen is Natural Earth II.
 */
export async function createSentinelLayer(assetId = SENTINEL2_ION_ASSET_ID): Promise<ImageryLayer> {
  return new ImageryLayer(await IonImageryProvider.fromAssetId(assetId));
}

/**
 * Build the Earth-at-Night layer, already tuned.
 *
 * Returns null rather than throwing when the asset is unavailable: losing city
 * lights costs the player a visual flourish, and taking the world down with it
 * would be wildly out of proportion. Cesium's own globe lighting still darkens
 * Sentinel, so the night side stays night — just unlit by human activity.
 */
export async function createEarthAtNightLayer(
  settings: EarthAtNightSettings = DEFAULT_EARTH_AT_NIGHT,
  onError?: (error: unknown) => void
): Promise<ImageryLayer | null> {
  if (!settings.enabled) return null;
  try {
    const layer = new ImageryLayer(await IonImageryProvider.fromAssetId(settings.assetId));
    applyEarthAtNightSettings(layer, settings);
    return layer;
  } catch (error) {
    // Reported once by the caller, never per frame.
    onError?.(error);
    return null;
  }
}

// ── Local detail blend ──────────────────────────────────────────────────────

/**
 * How strongly the local-detail layer should cover the global stack.
 *
 * Driven by **ground metres per screen pixel**, not by altitude. Altitude alone
 * is the wrong metric: the same 10,000 ft looks completely different through a
 * narrow FOV on a 4K display than through a wide one on a laptop, and the
 * question being asked is "can the player actually resolve more detail than
 * Sentinel carries", which is a screen-resolution question.
 *
 * Separate enter and exit thresholds, because a single one placed exactly where
 * the aircraft is cruising makes the detail layer fade in and out once a second
 * for as long as it stays there.
 */
export interface DetailBlendThresholds {
  /** Detail becomes eligible at or below this ground resolution. */
  enterMpp: number;
  /** Detail is fully dominant at or below this. */
  fullMpp: number;
  /** Detail is dropped again at or above this. Must exceed `enterMpp`. */
  exitMpp: number;
}

/**
 * Tied to Sentinel's actual resolution limit, not chosen for feel.
 *
 * Sentinel-2 on ion tops out at zoom level 13, which is about **19 m per pixel**
 * at the equator. Past that it has nothing to serve, and the globe falls back to
 * `baseColor` — a white world with the correct terrain and buildings standing on
 * it, which is exactly the defect these numbers exist to prevent.
 *
 * Smaller m/px means the player is closer and needs *more* detail, so the
 * coverage thresholds sit **above** Sentinel's limit, not below it: detail is
 * already at full strength by 22 m/px, while Sentinel can still serve, and
 * everything below that — where Sentinel has nothing — is fully covered.
 *
 * ```
 *   60 m/px  ── detail released ────────────────────────────────
 *   40 m/px  ── detail starts fading in
 *   22 m/px  ── detail FULLY covering
 *   19 m/px  ── Sentinel runs out          (must already be covered)
 *    0 m/px  ── ground
 * ```
 */
export const SENTINEL_MAX_ZOOM = 13;
export const SENTINEL_LIMIT_MPP = 156_543 / 2 ** SENTINEL_MAX_ZOOM;

export const DEFAULT_DETAIL_THRESHOLDS: DetailBlendThresholds = {
  enterMpp: 40,
  fullMpp: 22,
  exitMpp: 60
};

/**
 * Ground metres covered by one screen pixel, directly beneath the camera.
 *
 * A deliberately simple nadir approximation: slant range and pitch make it
 * optimistic when looking at the horizon, which is the safe direction to be
 * wrong in — it under-requests detail rather than over-requesting it.
 */
export function groundMetresPerPixel(
  altitudeMeters: number,
  verticalFovRad: number,
  viewportHeightPx: number
): number {
  if (viewportHeightPx <= 0 || verticalFovRad <= 0) return Number.POSITIVE_INFINITY;
  const groundHeight = 2 * Math.max(1, altitudeMeters) * Math.tan(verticalFovRad / 2);
  return groundHeight / viewportHeightPx;
}

/**
 * Target detail alpha for a ground resolution, with hysteresis.
 *
 * @param previous The alpha in force last frame, which is what makes the
 *   hysteresis band work: inside it, nothing changes.
 */
export function detailBlendFor(
  metresPerPixel: number,
  previous: number,
  thresholds: DetailBlendThresholds = DEFAULT_DETAIL_THRESHOLDS
): number {
  if (!Number.isFinite(metresPerPixel)) return 0;
  const { enterMpp, fullMpp, exitMpp } = thresholds;

  // Past the exit threshold the detail layer is gone regardless of history —
  // otherwise a climb would leave it faintly painted over the night side.
  if (metresPerPixel >= exitMpp) return 0;
  // Inside the hysteresis band, hold whatever was already decided.
  if (metresPerPixel > enterMpp) return previous > 0 ? previous : 0;
  if (metresPerPixel <= fullMpp) return 1;

  // Between "eligible" and "dominant", ramp smoothly. Sentinel and the night
  // layer stay underneath the whole way, so a missing detail tile shows Earth
  // rather than a hole.
  const t = (enterMpp - metresPerPixel) / Math.max(1e-6, enterMpp - fullMpp);
  return Math.min(1, Math.max(0, t));
}


/**
 * How strongly Earth at Night should contribute at a given ground resolution.
 *
 * Night is a lighting condition, so this never reaches zero while the sun is
 * down — the ground must not revert to looking like noon just because the
 * aircraft descended. But Black Marble is a ~500 m/px dataset, and shown at full
 * strength over a runway it is a field of orange blobs, so its contribution is
 * wound down as the player gets close enough to resolve real detail.
 *
 * ```
 *   high altitude   full configured nightAlpha   the civilisation pattern
 *   descent         tapering                     lights soften into a glow
 *   runway          a luminous wash              darkness, not blobs
 * ```
 *
 * Local night realism — runway lights, lit windows, street lighting — is a
 * separate system. This only has to stop the world looking like daytime.
 */
export function earthAtNightAlphaFor(
  metresPerPixel: number,
  settings: EarthAtNightSettings = DEFAULT_EARTH_AT_NIGHT,
  thresholds: DetailBlendThresholds = DEFAULT_DETAIL_THRESHOLDS
): number {
  const full = settings.nightAlpha;
  if (!Number.isFinite(metresPerPixel)) return full;
  // Above the detail band this is the only thing lighting the night side.
  if (metresPerPixel >= thresholds.enterMpp) return full;

  const floor = full * settings.lowAltitudeFloor;
  if (metresPerPixel <= thresholds.fullMpp) return floor;

  // Linear across the same band the detail layer ramps over, so the two move
  // together: as real imagery arrives, the coarse night texture steps back.
  const t = (metresPerPixel - thresholds.fullMpp)
    / Math.max(1e-6, thresholds.enterMpp - thresholds.fullMpp);
  return floor + (full - floor) * Math.min(1, Math.max(0, t));
}
