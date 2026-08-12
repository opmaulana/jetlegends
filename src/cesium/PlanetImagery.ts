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
 *   Earth at Night (3812)    far-scale human emission; fades by 50 m/px
 *            ↓
 *   local detail             Cesium or Google, where close enough to matter
 * ```
 *
 * The ordering is load-bearing: Earth at Night augments the global base, while
 * local photographic detail owns descent. Black Marble is faded to zero by
 * 50 m/px before its coarse texels can be magnified. Darkness itself comes from
 * globe lighting plus the night tone applied to both photographic layers. See
 * `earthAtNightAlphaFor` and `IMAGERY_ORDER`.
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
 * ## Why local detail sits above Earth at Night
 *
 * Black Marble is roughly 500 m per pixel, so it is a global emission tier, not
 * a local night basemap. It sits above Sentinel but below local detail and fades
 * completely before its source resolution becomes visible. Sentinel and local
 * detail are darkened directly at night, so removing 3812 during descent cannot
 * reveal a daytime-looking surface.
 *
 * Cesium orders by insertion index, so these are the indices the layers are
 * added at — expressed as a named scale so the intent survives someone adding a
 * fourth layer later.
 */
export const IMAGERY_ORDER = {
  sentinel: 0,
  earthAtNight: 1,
  localDetail: 2
} as const;

/**
 * Hard ceiling on Earth-at-Night's contribution, whatever the config says.
 *
 * A misconfigured 0.8 must not be able to reproduce the failure this bound
 * exists to prevent: Black Marble repainting the land as beige blobs. Tuning
 * lives below this; it cannot climb past it.
 */
export const EARTH_AT_NIGHT_MAX_ALPHA = 0.25;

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
  /**
   * Cesium's night-side mask multiplier. Held at 1.
   *
   * Strength is controlled through `layer.alpha` instead (see `nightStrength`),
   * because alpha also has to carry the global-tier LOD fade. Driving intensity
   * through `nightAlpha` while leaving `alpha` at its default 1.0 is what made
   * the overlay repaint the planet.
   */
  nightAlpha: number;
  /**
   * Peak overlay strength at full global tier, before LOD fade.
   *
   * Black Marble contributes *points and networks*, not ground cover. This is
   * an accent; anything approaching opacity turns it into a basemap.
   */
  nightStrength: number;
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
}

export const DEFAULT_EARTH_AT_NIGHT: EarthAtNightSettings = {
  enabled: true,
  assetId: EARTH_AT_NIGHT_ION_ASSET_ID,
  dayAlpha: 0,
  nightAlpha: 1,
  nightStrength: 0.18,
  // Near-neutral. The previous 1.45 contrast turned every lit region into a
  // glowing continent; intensity belongs to alpha, not to the tone curve.
  brightness: 0.75,
  contrast: 1.15,
  gamma: 1,
  saturation: 0.85,
  colorKeyEnabled: true,
  // Conservative: this only removes the near-black backdrop. It does nothing
  // about over-bright lit pixels, which are an alpha problem.
  colorKeyThreshold: 0.03
};

/** Tone controls applied to daytime photography as local night deepens. */
export interface NightImageryTone {
  brightness: number;
  contrast: number;
  gamma: number;
  saturation: number;
}

/**
 * Make Sentinel and local-detail photography unmistakably nocturnal without
 * fading either layer. Cesium globe lighting remains enabled for the physical
 * terminator, while this bounded tone curve closes the gap on render paths
 * where imagery otherwise retains near-daytime luminance after sunset.
 */
export function nightImageryTone(nightFactor: number): NightImageryTone {
  const night = Number.isFinite(nightFactor) ? Math.min(1, Math.max(0, nightFactor)) : 0;
  return {
    brightness: 1 - night * 0.76,
    contrast: 1 + night * 0.12,
    gamma: 1 - night * 0.16,
    saturation: 1 - night * 0.58
  };
}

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
  layer.colorToAlpha = (settings.colorKeyEnabled ? Color.BLACK.clone() : undefined) as Color;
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
 * Earth-at-Night's effective layer alpha, coupled to civilization LOD.
 *
 * ## The rule this encodes
 *
 * Earth at Night belongs to the **global imagery tier**. It is not a night
 * texture for local flight, so its strength follows `earthNightWeight` from the
 * civilization ladder rather than waiting for the independent basemap-detail
 * blend to finish:
 *
 * ```
 *   alpha = nightStrength × earthNightWeight
 * ```
 *
 * ```
 *   weight  1.00   orbit       alpha ≈ 0.18
 *   weight  0.45   transition  alpha ≈ 0.08
 *   weight  0.00   ≤50 m/px     alpha  = 0
 * ```
 *
 * ## Why there is no floor any more
 *
 * An earlier version kept a floor so the world would "stay night at every
 * altitude". That conflated two different things and produced the defect it was
 * meant to avoid: a beige Black Marble wash lying on top of Google's imagery at
 * 25,000 ft.
 *
 * Night darkness does not come from this layer. It comes from Cesium's globe
 * lighting physically darkening whatever imagery is on the surface — Sentinel
 * or Google alike. Turn this layer off entirely and night is still night. All
 * this adds is human illumination, and at local scale there is no honest way to
 * add it from a global dataset.
 */
export function earthAtNightAlphaFor(
  earthNightWeight: number,
  settings: EarthAtNightSettings = DEFAULT_EARTH_AT_NIGHT
): number {
  const globalTier = Number.isFinite(earthNightWeight)
    ? Math.min(1, Math.max(0, earthNightWeight))
    : 0;
  const strength = Math.max(0, settings.nightStrength);
  return Math.min(EARTH_AT_NIGHT_MAX_ALPHA, strength * globalTier);
}

/**
 * Force the imagery collection into its architectural order.
 *
 * Provider promises resolve independently, and insertion order is therefore not
 * something the construction code can guarantee on its own. This is the
 * backstop: Sentinel on the bottom, the night overlay directly above it, and
 * every local-detail layer above that. Called after any layer is added,
 * replaced, or the world source changes.
 *
 * Returns whether the collection already satisfied the invariant, so a caller
 * can report a violation rather than silently repairing one for ever.
 */
export function enforceImageryLayerOrder(
  layers: {
    length: number;
    indexOf(layer: ImageryLayer): number;
    lowerToBottom(layer: ImageryLayer): void;
    raiseToTop(layer: ImageryLayer): void;
  },
  sentinel: ImageryLayer | undefined,
  earthAtNight: ImageryLayer | undefined,
  detail: readonly ImageryLayer[] = []
): boolean {
  const before = [
    sentinel ? layers.indexOf(sentinel) : -1,
    earthAtNight ? layers.indexOf(earthAtNight) : -1,
    ...detail.map((layer) => layers.indexOf(layer))
  ];

  // Bottom-up: each raiseToTop puts the next layer above everything already
  // placed, which yields exactly the intended stack regardless of how they
  // arrived.
  if (sentinel) layers.lowerToBottom(sentinel);
  if (earthAtNight) layers.raiseToTop(earthAtNight);
  for (const layer of detail) layers.raiseToTop(layer);

  const after = [
    sentinel ? layers.indexOf(sentinel) : -1,
    earthAtNight ? layers.indexOf(earthAtNight) : -1,
    ...detail.map((layer) => layers.indexOf(layer))
  ];
  return before.every((value, index) => value === after[index]);
}

// ── Debug isolation ─────────────────────────────────────────────────────────

/**
 * Which part of the imagery stack to look at.
 *
 * `composite` is the shipping behaviour; the rest force one layer into view so
 * a fault can be attributed instead of guessed at. Both compositing bugs that
 * reached runtime — a night overlay ordered above local detail, and a layer
 * alpha left at Cesium's default — would have been a five-second diagnosis with
 * these.
 */
export type ImageryDebugMode = "composite" | "sentinel" | "night" | "detail";

export const IMAGERY_DEBUG_MODES: readonly ImageryDebugMode[] = [
  "composite",
  "sentinel",
  "night",
  "detail"
];

/** Alphas and masks to force onto the stack this frame. */
export interface ImageryLayerTargets {
  sentinelAlpha: number;
  /** Earth-at-Night layer alpha. */
  nightAlpha: number;
  /**
   * Earth-at-Night `dayAlpha`.
   *
   * Normally 0 so the overlay only appears on the dark side. The isolation
   * modes raise it to 1 so the dataset can be inspected at midday without
   * having to fly to the terminator or scrub the clock.
   */
  nightDayAlpha: number;
  nightShow: boolean;
  detailAlpha: number;
  detailShow: boolean;
}

/**
 * What each layer should be doing, for a mode and a detail blend.
 *
 * The isolation modes deliberately ignore `detailBlend`. That is the entire
 * point: the LOD curve is one of the things being debugged, so a mode that
 * still obeyed it could not answer "is the detail provider even working at this
 * altitude". Forcing the alphas separates *is the layer loading* from *is the
 * LOD promoting it*.
 */
export function imageryDebugTargets(
  mode: ImageryDebugMode,
  detailBlend: number,
  settings: EarthAtNightSettings = DEFAULT_EARTH_AT_NIGHT,
  earthNightWeight?: number
): ImageryLayerTargets {
  const blend = Math.min(1, Math.max(0, Number.isFinite(detailBlend) ? detailBlend : 0));
  // Preserve the imagery-only helper contract when no LOD is supplied. The
  // live renderer always provides the actual civilization-ladder weight.
  const nightLod = earthNightWeight ?? 1 - blend * blend * (3 - 2 * blend);

  switch (mode) {
    case "sentinel":
      // Sentinel alone. If this is blank the fault is the base provider, and
      // nothing above it is worth investigating yet.
      return {
        sentinelAlpha: 1,
        nightAlpha: 0,
        nightDayAlpha: 0,
        nightShow: false,
        detailAlpha: 0,
        detailShow: false
      };

    case "night":
      // Black Marble at full strength over Sentinel, at any altitude and in
      // daylight. Deliberately *not* the shipping 0.18 — this is for seeing
      // what the dataset contains, not what it should contribute.
      return {
        sentinelAlpha: 1,
        nightAlpha: 1,
        nightDayAlpha: 1,
        nightShow: settings.enabled,
        detailAlpha: 0,
        detailShow: false
      };

    case "detail":
      // Local detail forced fully opaque regardless of ground resolution, with
      // Sentinel underneath as the fallback so a missing tile reads as a hole
      // in the detail layer rather than as a black void.
      return {
        sentinelAlpha: 1,
        nightAlpha: 0,
        nightDayAlpha: 0,
        nightShow: false,
        detailAlpha: 1,
        detailShow: true
      };

    case "composite":
    default:
      return {
        sentinelAlpha: 1,
        nightAlpha: earthAtNightAlphaFor(nightLod, settings),
        nightDayAlpha: settings.dayAlpha,
        nightShow: earthAtNightAlphaFor(nightLod, settings) > 0.002,
        detailAlpha: blend,
        detailShow: blend > 0.001
      };
  }
}

/** Cycle to the next mode, for a single debug hotkey. */
export function nextImageryDebugMode(mode: ImageryDebugMode): ImageryDebugMode {
  const index = IMAGERY_DEBUG_MODES.indexOf(mode);
  return IMAGERY_DEBUG_MODES[(index + 1) % IMAGERY_DEBUG_MODES.length];
}
