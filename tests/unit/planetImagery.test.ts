import { Color, ImageryLayer } from "cesium";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EARTH_AT_NIGHT,
  EARTH_AT_NIGHT_ION_ASSET_ID,
  IMAGERY_ORDER,
  NATURAL_EARTH_II_ION_ASSET_ID,
  SENTINEL2_ION_ASSET_ID,
  SENTINEL_LIMIT_MPP,
  EARTH_AT_NIGHT_MAX_ALPHA,
  enforceImageryLayerOrder,
  imageryDebugTargets,
  nightImageryTone,
  nextImageryDebugMode,
  IMAGERY_DEBUG_MODES,
  DEFAULT_DETAIL_THRESHOLDS,
  applyEarthAtNightSettings,
  detailBlendFor,
  earthAtNightAlphaFor,
  groundMetresPerPixel,
  createEarthAtNightLayer,
  planetImageryPlan
} from "../../src/cesium/PlanetImagery";
import { readCesiumFlightConfig } from "../../src/cesium/CesiumFlightConfig";
import type { CesiumWorldSource } from "../../src/cesium/CesiumWorldSource";

/**
 * The planetary imagery stack.
 *
 * The invariant under test: there is **one Earth**. Sentinel-2 is the planet and
 * stays there through local midnight; Earth at Night adds human light emission
 * to the dark side of that same planet. Sunset changes the lighting, never the
 * dataset.
 */

const ALL: CesiumWorldSource[] = ["cesium-standard", "hybrid", "google-photorealistic"];

describe("nocturnal basemap tone", () => {
  it("keeps full alpha but darkens and desaturates the photography", () => {
    expect(nightImageryTone(0)).toEqual({
      brightness: 1,
      contrast: 1,
      gamma: 1,
      saturation: 1
    });
    const night = nightImageryTone(1);
    expect(night.brightness).toBeLessThan(0.3);
    expect(night.gamma).toBeLessThan(0.9);
    expect(night.saturation).toBeLessThan(0.5);
    expect(night.contrast).toBeGreaterThan(1);
  });

  it("is bounded for invalid and out-of-range factors", () => {
    expect(nightImageryTone(Number.NaN)).toEqual(nightImageryTone(0));
    expect(nightImageryTone(-1)).toEqual(nightImageryTone(0));
    expect(nightImageryTone(2)).toEqual(nightImageryTone(1));
  });
});

describe("the global imagery datasets", () => {
  it("uses Sentinel-2 as the Earth", () => {
    expect(SENTINEL2_ION_ASSET_ID).toBe(3954);
  });

  it("uses Earth at Night for human light emission", () => {
    expect(EARTH_AT_NIGHT_ION_ASSET_ID).toBe(3812);
    expect(DEFAULT_EARTH_AT_NIGHT.assetId).toBe(3812);
  });

  it("never loads Natural Earth II, in any mode, for any purpose", () => {
    // Not a base, not a fallback, not a night layer, not a transition layer.
    for (const source of ALL) {
      expect(planetImageryPlan(source).assetIds).not.toContain(NATURAL_EARTH_II_ION_ASSET_ID);
    }
    expect(readCesiumFlightConfig().sentinelAssetId)
      .not.toBe(NATURAL_EARTH_II_ION_ASSET_ID);
    expect(readCesiumFlightConfig().earthAtNight.assetId)
      .not.toBe(NATURAL_EARTH_II_ION_ASSET_ID);
  });
});

describe("what each world source puts on the planet", () => {
  it("gives both Cesium-globe modes Sentinel plus Earth at Night", () => {
    for (const source of ["cesium-standard", "hybrid"] as const) {
      const plan = planetImageryPlan(source);
      expect(plan.sentinel).toBe(true);
      expect(plan.earthAtNight).toBe(true);
      expect(plan.assetIds).toEqual([SENTINEL2_ION_ASSET_ID, EARTH_AT_NIGHT_ION_ASSET_ID]);
    }
  });

  it("gives both globe modes local detail, because Sentinel cannot reach the ground", () => {
    // Sentinel tops out around 19 m/px. Without something above it the world is
    // white from roughly 3,000 ft down — correct terrain and buildings standing
    // on nothing. Hybrid details with Google 2D, standard with Cesium World
    // Imagery, but neither can go without.
    expect(planetImageryPlan("hybrid").localDetail).toBe(true);
    expect(planetImageryPlan("cesium-standard").localDetail).toBe(true);
  });

  it("puts no imagery at all behind Google Photorealistic", () => {
    // Google's 3D tiles carry their own geometry and colour. A Sentinel globe
    // behind them is a second Earth nobody can see, paid for in bandwidth and
    // depth conflicts.
    const plan = planetImageryPlan("google-photorealistic");
    expect(plan.sentinel).toBe(false);
    expect(plan.earthAtNight).toBe(false);
    expect(plan.localDetail).toBe(false);
    expect(plan.assetIds).toHaveLength(0);
  });
});

describe("layer order is load-bearing", () => {
  it("stacks Sentinel, then the night overlay, then local detail", () => {
    // Detail must be able to cover the night overlay. With night on top it
    // painted a beige Black Marble wash over Google's imagery at 25,000 ft,
    // which is the defect this ordering exists to prevent.
    expect(IMAGERY_ORDER.sentinel).toBe(0);
    expect(IMAGERY_ORDER.earthAtNight).toBe(1);
    expect(IMAGERY_ORDER.localDetail).toBeGreaterThan(IMAGERY_ORDER.earthAtNight);
  });
});

describe("Earth at Night is a light layer, not a night map", () => {
  it("contributes nothing on the sunlit side", () => {
    // The whole reason a single orbital frame can show daylight, terminator and
    // city lights at once. A global "is it night for the player" boolean would
    // be wrong for any camera seeing more than one time zone.
    expect(DEFAULT_EARTH_AT_NIGHT.dayAlpha).toBe(0);
  });

  it("contributes meaningfully on the dark side without becoming opaque", () => {
    // nightAlpha is the night-side *mask* and stays at 1; the visible strength
    // is layer alpha, which must be an accent rather than a repaint.
    expect(DEFAULT_EARTH_AT_NIGHT.nightAlpha).toBe(1);
    expect(earthAtNightAlphaFor(1)).toBeGreaterThan(0);
    expect(earthAtNightAlphaFor(1)).toBeLessThanOrEqual(EARTH_AT_NIGHT_MAX_ALPHA);
  });

  it("keys the near-black background out so Sentinel survives underneath", () => {
    expect(DEFAULT_EARTH_AT_NIGHT.colorKeyEnabled).toBe(true);
    // Too high and dim settlements are keyed away with the background, which is
    // the more damaging error: small towns are most of what makes the night
    // side read as inhabited.
    expect(DEFAULT_EARTH_AT_NIGHT.colorKeyThreshold).toBeGreaterThan(0);
    expect(DEFAULT_EARTH_AT_NIGHT.colorKeyThreshold).toBeLessThan(0.15);
  });

  it("writes every appearance value onto the layer", () => {
    const layer = Object.create(ImageryLayer.prototype) as ImageryLayer;
    applyEarthAtNightSettings(layer, DEFAULT_EARTH_AT_NIGHT);
    expect(layer.dayAlpha).toBe(0);
    expect(layer.nightAlpha).toBe(DEFAULT_EARTH_AT_NIGHT.nightAlpha);
    expect(layer.brightness).toBe(DEFAULT_EARTH_AT_NIGHT.brightness);
    expect(layer.contrast).toBe(DEFAULT_EARTH_AT_NIGHT.contrast);
    expect(layer.gamma).toBe(DEFAULT_EARTH_AT_NIGHT.gamma);
    expect(layer.saturation).toBe(DEFAULT_EARTH_AT_NIGHT.saturation);
    expect((layer.colorToAlpha as Color | undefined)?.equals(Color.BLACK)).toBe(true);
    expect(layer.colorToAlphaThreshold).toBe(DEFAULT_EARTH_AT_NIGHT.colorKeyThreshold);
  });

  it("turns colour keying off cleanly rather than leaving a stale key", () => {
    const layer = Object.create(ImageryLayer.prototype) as ImageryLayer;
    applyEarthAtNightSettings(layer, DEFAULT_EARTH_AT_NIGHT);
    applyEarthAtNightSettings(layer, { ...DEFAULT_EARTH_AT_NIGHT, colorKeyEnabled: false });
    expect(layer.colorToAlpha).toBeUndefined();
  });

  it("is a property write, not a provider rebuild", () => {
    // Time of day must never cause providers to be recreated: a day/night scrub
    // would otherwise thrash the network and leak layers.
    const layer = Object.create(ImageryLayer.prototype) as ImageryLayer;
    applyEarthAtNightSettings(layer, DEFAULT_EARTH_AT_NIGHT);
    const before = layer.imageryProvider;
    applyEarthAtNightSettings(layer, { ...DEFAULT_EARTH_AT_NIGHT, nightAlpha: 0.3 });
    expect(layer.imageryProvider).toBe(before);
    expect(layer.nightAlpha).toBe(0.3);
  });
});

describe("a night-layer failure never blanks the Earth", () => {
  it("returns null and reports once instead of throwing", async () => {
    const errors: unknown[] = [];
    // Asset id that cannot resolve without a token in the test environment.
    const layer = await createEarthAtNightLayer(
      { ...DEFAULT_EARTH_AT_NIGHT, assetId: -1 },
      (error) => errors.push(error)
    );
    expect(layer).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("builds nothing when the layer is disabled", async () => {
    const layer = await createEarthAtNightLayer({
      ...DEFAULT_EARTH_AT_NIGHT,
      enabled: false
    });
    expect(layer).toBeNull();
  });
});

describe("configuration", () => {
  it("defaults Sentinel and Earth at Night to the intended assets", () => {
    const config = readCesiumFlightConfig();
    expect(config.sentinelAssetId).toBe(SENTINEL2_ION_ASSET_ID);
    expect(config.earthAtNight.assetId).toBe(EARTH_AT_NIGHT_ION_ASSET_ID);
    expect(config.earthAtNight.dayAlpha).toBe(0);
  });
});

describe("local detail is gated by what the player can resolve", () => {
  it("measures ground resolution rather than trusting altitude alone", () => {
    // The same altitude looks completely different through a narrow FOV on a
    // 4K display than a wide one on a laptop.
    const high = groundMetresPerPixel(11_000, Math.PI / 3, 1080);
    const low = groundMetresPerPixel(300, Math.PI / 3, 1080);
    expect(high).toBeGreaterThan(low);
    // A taller viewport resolves more ground per pixel, i.e. a smaller number.
    expect(groundMetresPerPixel(11_000, Math.PI / 3, 2160)).toBeLessThan(high);
    expect(groundMetresPerPixel(11_000, Math.PI / 3, 0)).toBe(Number.POSITIVE_INFINITY);
  });

  it("loads no detail at global resolutions", () => {
    expect(detailBlendFor(40, 0)).toBe(0);
    expect(detailBlendFor(Number.POSITIVE_INFINITY, 0)).toBe(0);
  });

  it("goes fully detailed once the ground is close enough to resolve", () => {
    expect(detailBlendFor(DEFAULT_DETAIL_THRESHOLDS.fullMpp, 0)).toBe(1);
    expect(detailBlendFor(1, 0)).toBe(1);
  });

  it("ramps smoothly between eligible and dominant", () => {
    // Sampled inside the 22..40 m/px band, where the ramp actually lives.
    const mid = detailBlendFor(31, 0);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1);
    // Monotonic: getting closer never reduces coverage.
    expect(detailBlendFor(26, 0)).toBeGreaterThan(mid);
  });

  it("is fully covering before Sentinel runs out of zoom levels", () => {
    // The defect this pins: Sentinel stops at zoom 13 (~19 m/px) and the globe
    // falls back to a white baseColor. Detail must be at full strength by then,
    // not merely beginning to fade in.
    // Smaller m/px means closer, so full coverage must be reached *above*
    // Sentinel's limit — by the time the player is close enough for Sentinel to
    // give up, detail is already carrying the ground alone.
    expect(DEFAULT_DETAIL_THRESHOLDS.fullMpp).toBeGreaterThan(SENTINEL_LIMIT_MPP);
    expect(detailBlendFor(SENTINEL_LIMIT_MPP, 0)).toBe(1);
    // …and anywhere below it, always fully covered.
    for (const mpp of [10, 5, 1, 0.2]) expect(detailBlendFor(mpp, 0)).toBe(1);
  });

  it("does not oscillate while cruising on a threshold", () => {
    // The defect this prevents: a single threshold placed where the aircraft is
    // cruising fades the layer in and out once a second for as long as it sits
    // there. Inside the hysteresis band the previous decision is held.
    const inBand = (DEFAULT_DETAIL_THRESHOLDS.enterMpp + DEFAULT_DETAIL_THRESHOLDS.exitMpp) / 2;
    expect(detailBlendFor(inBand, 0)).toBe(0);
    expect(detailBlendFor(inBand, 0.8)).toBe(0.8);

    let alpha = 0;
    const seen = new Set<number>();
    for (let frame = 0; frame < 200; frame += 1) {
      alpha = detailBlendFor(inBand + (frame % 2 === 0 ? 0.2 : -0.2), alpha);
      seen.add(alpha);
    }
    // Jitter around the band must not produce a stream of new values.
    expect(seen.size).toBe(1);
  });

  it("drops detail completely once well above the exit threshold", () => {
    // Otherwise a climb leaves it faintly painted over the night side.
    expect(detailBlendFor(DEFAULT_DETAIL_THRESHOLDS.exitMpp + 1, 1)).toBe(0);
  });

  it("keeps the exit threshold above the enter threshold", () => {
    expect(DEFAULT_DETAIL_THRESHOLDS.exitMpp)
      .toBeGreaterThan(DEFAULT_DETAIL_THRESHOLDS.enterMpp);
    expect(DEFAULT_DETAIL_THRESHOLDS.fullMpp)
      .toBeLessThan(DEFAULT_DETAIL_THRESHOLDS.enterMpp);
  });
});

describe("Earth at Night follows the global imagery tier", () => {
  it("is an accent, never a basemap", () => {
    // The reported defect: giant blurred beige blobs repainting the land.
    expect(DEFAULT_EARTH_AT_NIGHT.nightStrength).toBeLessThanOrEqual(0.25);
    expect(earthAtNightAlphaFor(1)).toBeLessThanOrEqual(EARTH_AT_NIGHT_MAX_ALPHA);
  });

  it("cannot exceed the hard ceiling even if misconfigured", () => {
    const reckless = { ...DEFAULT_EARTH_AT_NIGHT, nightStrength: 0.9 };
    expect(earthAtNightAlphaFor(1, reckless)).toBe(EARTH_AT_NIGHT_MAX_ALPHA);
  });

  it("weakens as local detail takes over", () => {
    const orbit = earthAtNightAlphaFor(1);
    const descent = earthAtNightAlphaFor(0.5);
    const approach = earthAtNightAlphaFor(0.1);
    expect(orbit).toBeGreaterThan(descent);
    expect(descent).toBeGreaterThan(approach);
  });

  it("is effectively invisible once detail owns the ground", () => {
    // Hard invariant: detail always wins.
    expect(earthAtNightAlphaFor(0.02)).toBeLessThanOrEqual(0.005);
    expect(earthAtNightAlphaFor(0)).toBe(0);
  });

  it("controls strength through alpha, leaving the night mask alone", () => {
    // nightAlpha is Cesium's night-side mask. Driving intensity through it
    // while alpha stayed at its default 1.0 is what repainted the planet.
    expect(DEFAULT_EARTH_AT_NIGHT.nightAlpha).toBe(1);
    expect(DEFAULT_EARTH_AT_NIGHT.dayAlpha).toBe(0);
  });

  it("keeps its tone curve near neutral", () => {
    // Intensity belongs to alpha. A 1.45 contrast turned every lit region into
    // a glowing continent.
    expect(DEFAULT_EARTH_AT_NIGHT.contrast).toBeLessThanOrEqual(1.25);
    expect(DEFAULT_EARTH_AT_NIGHT.gamma).toBe(1);
    expect(DEFAULT_EARTH_AT_NIGHT.brightness).toBeLessThanOrEqual(0.85);
    // Conservative black key: it removes the backdrop, not bright pixels.
    expect(DEFAULT_EARTH_AT_NIGHT.colorKeyThreshold).toBeLessThanOrEqual(0.04);
  });

  it("does not control darkness — that is globe lighting's job", () => {
    // Turning the overlay off must leave a correctly dark night Earth, so
    // nothing here may reduce Sentinel. Sentinel is never faded by this module.
    const disabled = { ...DEFAULT_EARTH_AT_NIGHT, enabled: false };
    expect(planetImageryPlan("cesium-standard").sentinel).toBe(true);
    expect(disabled.enabled).toBe(false);
  });
});

describe("layer order is enforced, not assumed", () => {
  const fakeLayer = () => ({}) as unknown as ImageryLayer;

  function collection(initial: ImageryLayer[]) {
    const order = [...initial];
    return {
      order,
      length: order.length,
      indexOf: (l: ImageryLayer) => order.indexOf(l),
      lowerToBottom: (l: ImageryLayer) => {
        order.splice(order.indexOf(l), 1);
        order.unshift(l);
      },
      raiseToTop: (l: ImageryLayer) => {
        order.splice(order.indexOf(l), 1);
        order.push(l);
      }
    };
  }

  it("repairs a stack where night ended up above detail", () => {
    // Exactly the async-resolution hazard: providers settle in any order.
    const sentinel = fakeLayer();
    const night = fakeLayer();
    const detail = fakeLayer();
    const layers = collection([sentinel, detail, night]);

    const wasOrdered = enforceImageryLayerOrder(layers, sentinel, night, [detail]);

    expect(wasOrdered).toBe(false);
    expect(layers.order.indexOf(sentinel)).toBe(0);
    expect(layers.order.indexOf(night)).toBe(1);
    expect(layers.order.indexOf(detail)).toBe(2);
  });

  it("reports an already-correct stack as unchanged", () => {
    const sentinel = fakeLayer();
    const night = fakeLayer();
    const detail = fakeLayer();
    const layers = collection([sentinel, night, detail]);
    expect(enforceImageryLayerOrder(layers, sentinel, night, [detail])).toBe(true);
  });

  it("works when the night layer failed to load", () => {
    const sentinel = fakeLayer();
    const detail = fakeLayer();
    const layers = collection([detail, sentinel]);
    enforceImageryLayerOrder(layers, sentinel, undefined, [detail]);
    expect(layers.order.indexOf(sentinel)).toBe(0);
    expect(layers.order.indexOf(detail)).toBe(1);
  });
});

describe("imagery isolation modes", () => {
  it("shows Sentinel alone, so a blank base is unambiguous", () => {
    const t = imageryDebugTargets("sentinel", 1);
    expect(t.sentinelAlpha).toBe(1);
    expect(t.nightShow).toBe(false);
    expect(t.detailShow).toBe(false);
  });

  it("shows the night dataset at any altitude and in daylight", () => {
    // detailBlend 1 would normally have faded it to zero, and dayAlpha 0 would
    // hide it on the sunlit side. Both are overridden — that is the point.
    const t = imageryDebugTargets("night", 1);
    expect(t.nightAlpha).toBe(1);
    expect(t.nightDayAlpha).toBe(1);
    expect(t.nightShow).toBe(true);
    expect(t.detailShow).toBe(false);
  });

  it("respects the night layer being switched off entirely", () => {
    const t = imageryDebugTargets("night", 0, { ...DEFAULT_EARTH_AT_NIGHT, enabled: false });
    expect(t.nightShow).toBe(false);
  });

  it("forces local detail regardless of ground resolution", () => {
    // Separates "is the provider working" from "is the LOD promoting it".
    const t = imageryDebugTargets("detail", 0);
    expect(t.detailAlpha).toBe(1);
    expect(t.detailShow).toBe(true);
    expect(t.nightShow).toBe(false);
    // Sentinel stays underneath, so a missing tile reads as a hole rather than
    // a black void.
    expect(t.sentinelAlpha).toBe(1);
  });

  it("leaves the shipping path untouched in composite mode", () => {
    for (const blend of [0, 0.5, 1]) {
      const t = imageryDebugTargets("composite", blend);
      expect(t.detailAlpha).toBe(blend);
      const fallbackNightLod = 1 - blend * blend * (3 - 2 * blend);
      expect(t.nightAlpha).toBeCloseTo(earthAtNightAlphaFor(fallbackNightLod), 9);
      expect(t.nightDayAlpha).toBe(0);
    }
  });

  it("never dims Sentinel in any mode", () => {
    // Sentinel is the fallback beneath everything; dimming it would turn a
    // missing detail tile into a hole in the planet.
    for (const mode of IMAGERY_DEBUG_MODES) {
      expect(imageryDebugTargets(mode, 0.5).sentinelAlpha).toBe(1);
    }
  });

  it("cycles through every mode and returns to composite", () => {
    let mode = IMAGERY_DEBUG_MODES[0];
    const seen = [mode];
    for (let i = 0; i < IMAGERY_DEBUG_MODES.length - 1; i += 1) {
      mode = nextImageryDebugMode(mode);
      seen.push(mode);
    }
    expect(new Set(seen).size).toBe(IMAGERY_DEBUG_MODES.length);
    expect(nextImageryDebugMode(mode)).toBe("composite");
  });
});
