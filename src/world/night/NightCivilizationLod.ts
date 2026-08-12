/**
 * The night civilization LOD ladder.
 *
 * ## What this file decides
 *
 * A city at night is not one thing that gets bigger as you descend. It is a
 * *stack of representations* of the same physical fact — humans emit light —
 * each of which is the only honest one at its own scale:
 *
 * ```
 *   EARTH AT NIGHT      global emission, ~500 m/px, no structure at all
 *          ↓
 *   CITY / DISTRICT     clusters of emission, still no geometry
 *          ↓
 *   ROAD NETWORK        major corridors, then the local street grid
 *          ↓
 *   BUILDING MASS       generated/semantic proxies, then real aggregate
 *          ↓
 *   FLOORS
 *          ↓
 *   WINDOWS
 *          ↓
 *   STREETLAMPS · TRAFFIC · LOCAL SPILL
 * ```
 *
 * The failure this exists to prevent is the one every naive implementation
 * produces: Earth at Night fades out on descent, the successor representation
 * has not begun yet, and the player flies through an altitude band where a lit
 * metropolis is a black hole in the ground. Then, lower still, windows pop in
 * and the city returns. The city must never get *darker* on the way down.
 *
 * ## Ground metres per pixel is the signal
 *
 * Not altitude. The question each weight answers is "can the player resolve
 * this structure", which is a screen-resolution question: the same 10,000 ft
 * through a narrow FOV on a 4K display resolves several times more than a wide
 * FOV on a laptop. Altitude enters only through {@link NightLodContext}, and
 * only as a *gate* that can suppress near-field detail — never as a brightness
 * multiplier. See `nearFieldAltitudeGate`.
 *
 * ## Two normalized families, and everything else is additive
 *
 * `earthNight`, `cityCluster`, `buildingProxy` and `buildingAggregate` are four
 * renderings of *one* quantity: the aggregate light of built mass. Summing them
 * at full strength would paint the same city four times — §11's overexposed
 * city. They are therefore normalized so their total never exceeds one, which
 * makes every handoff a crossfade by construction.
 *
 * `majorRoadGlow` and `localRoadGlow` are the same two-representation story for
 * the transport network.
 *
 * `floor`, `window`, `streetLamp`, `traffic` and `localLightInteraction` are
 * *not* normalized against anything. They are genuinely new structure that only
 * becomes resolvable close in, and they are the mechanism by which descent
 * produces a controlled increase in perceived local luminance — §10. They rise
 * monotonically with descent and never fade, so nothing they contribute can be
 * taken away again.
 *
 * The invariant that ties it together is
 * {@link perceivedCivilizationEnergy}: monotonically non-decreasing as ground
 * resolution improves, asserted across the whole descent in
 * `tests/unit/nightDescent.test.ts`.
 */

export interface NightCivilizationWeights {
  /** NASA Black Marble / Earth at Night imagery. Global tier only. */
  earthNightWeight: number;
  /** Sprite clusters standing in for districts that have no resolvable geometry. */
  cityClusterWeight: number;
  /** Motorway/trunk/primary corridor glow — the first structure to appear. */
  majorRoadGlowWeight: number;
  /** The local street grid, once individual carriageways resolve. */
  localRoadGlowWeight: number;
  /** Generated/semantic building mass-light, before real facades resolve. */
  buildingProxyWeight: number;
  /** Whole-building emission on actual footprint geometry. */
  buildingAggregateWeight: number;
  /** Per-storey banding within a lit building. */
  floorWeight: number;
  /** Individual panes. */
  windowWeight: number;
  /** Individually resolvable street lighting fixtures. */
  streetLampWeight: number;
  /** Headlights and taillights on the road network. */
  trafficWeight: number;
  /** Ground and facade spill — light landing on surfaces near its source. */
  localLightInteractionWeight: number;
}

/**
 * Supporting context. Never the primary signal.
 *
 * `altitudeMeters` exists to close one specific hole: ground resolution alone
 * cannot distinguish "300 ft over Manhattan" from "cruising at FL380 with the
 * camera zoomed hard". Both report a small m/px. Cruise keeps the aggregate
 * traffic and street-light network required at that scale, but altitude caps
 * fully resolved fixtures and suppresses local ground spill. Context can only
 * *reduce* near-field detail; it can never add brightness.
 */
export interface NightLodContext {
  altitudeMeters?: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(value: number, minimum: number, maximum: number): number {
  const t = clamp01((value - minimum) / Math.max(1e-9, maximum - minimum));
  return t * t * (3 - 2 * t);
}

/**
 * A representation's band on the descending m/px axis.
 *
 * Read the arguments in flight order — the player descends from `appearAt`
 * toward `goneAt`:
 *
 * ```
 *   appearAt ── first hint ──→ fullAt ─── plateau ─── holdUntil ──→ goneAt
 *    (coarse)                                                       (fine)
 * ```
 *
 * `goneAt = 0` means the representation never fades: it is the terminal one for
 * its family and stays at full strength all the way to the ground.
 */
function band(
  metresPerPixel: number,
  appearAt: number,
  fullAt: number,
  holdUntil: number,
  goneAt: number
): number {
  const arriving = 1 - smoothstep(metresPerPixel, fullAt, appearAt);
  const leaving = goneAt <= 0 ? 1 : smoothstep(metresPerPixel, goneAt, holdUntil);
  return clamp01(arriving * leaving);
}

/**
 * A weight that rises as resolution improves and then never falls.
 *
 * Interpolated in log space because these are the near-field terms, and the
 * span they have to cover (roughly 20 m/px down to 0.15 m/px) is more than two
 * decades. A linear smoothstep over that range spends almost all of its
 * transition in one octave and is flat everywhere else — a dead band by another
 * name.
 */
function logRamp(metresPerPixel: number, fullAt: number, zeroAt: number): number {
  if (!Number.isFinite(metresPerPixel)) return 0;
  if (metresPerPixel <= 0) return 1;
  return 1 - smoothstep(Math.log10(metresPerPixel), Math.log10(fullAt), Math.log10(zeroAt));
}

/**
 * How much of the near field the aircraft's altitude permits.
 *
 * Unity below ~13,000 ft, where the near-field representations are the honest
 * ones. Falls away above that so a zoomed camera at cruise cannot manufacture
 * streetlamps it has no business resolving.
 */
function nearFieldAltitudeGate(altitudeMeters: number | undefined): number {
  if (altitudeMeters === undefined || !Number.isFinite(altitudeMeters)) return 1;
  return 1 - smoothstep(altitudeMeters, 4_000, 14_000);
}

/**
 * Keep the network hint of a near-field representation at cruise while
 * preventing a telephoto camera from resolving it all the way to fixture
 * scale. This is a ceiling, not a brightness multiplier: weights below the
 * ceiling pass through untouched.
 */
function cruiseDetailCeiling(altitudeMeters: number | undefined): number {
  return 0.18 + 0.82 * nearFieldAltitudeGate(altitudeMeters);
}

/** Share each member of a family of the same quantity so their total is ≤ 1. */
function shareFamily(raw: readonly number[]): number[] {
  const total = raw.reduce((sum, value) => sum + value, 0);
  const divisor = Math.max(1, total);
  return raw.map((value) => value / divisor);
}

/**
 * The complete weight set for a ground resolution.
 *
 * Every returned value is finite, in `[0, 1]`, and continuous in
 * `groundMetresPerPixel`.
 */
export function nightCivilizationLod(
  groundMetresPerPixel: number,
  context: NightLodContext = {}
): NightCivilizationWeights {
  const mpp = Number.isFinite(groundMetresPerPixel)
    ? Math.max(0, groundMetresPerPixel)
    : 1_000_000;

  // ── Mass family ───────────────────────────────────────────────────────────
  // Earth at Night completes its handoff by 50 m/px. The fractional exponent
  // holds it near dominant at 250 m/px while putting it near the requested
  // ~0.45 at 120 m/px.
  const earthNightWeight = Math.pow(smoothstep(mpp, 50, 250), 0.6);
  const localMassShare = 1 - earthNightWeight;

  // Keep all three semantic mass representations materially present through
  // the 20→8 m/px cruise band. These factors shape their shares; the
  // normalized family still represents one city only.
  const cityClusterRaw = band(mpp, 400, 120, 20, 3) * 0.8;
  const buildingProxyRaw = band(mpp, 200, 70, 25, 2) * 0.9;
  // No low-end fade. Aggregate emission is what a building *is* at night;
  // floors and windows are structure drawn inside it, not a replacement for
  // it. Fading it out beneath ~8 m/px is what used to make the city dim
  // between "too close for massing" and "close enough for panes".
  const buildingAggregateRaw = band(mpp, 120, 30, 0, 0) * 1.8;
  const localMassRaw = [cityClusterRaw, buildingProxyRaw, buildingAggregateRaw] as const;
  const localMassTotal = localMassRaw.reduce((sum, value) => sum + value, 0);
  const [cityClusterWeight, buildingProxyWeight, buildingAggregateWeight] =
    localMassTotal > 0
      ? localMassRaw.map((value) => (value / localMassTotal) * localMassShare)
      : [0, 0, 0];

  // ── Road family ───────────────────────────────────────────────────────────
  // Major corridors begin as a hint from world scale — the interstate spine is
  // the first human structure legible from orbit — and hand over to the local
  // grid, which is terminal and never fades.
  const majorRoadGlowRaw = band(mpp, 350, 100, 8, 1) * 1.4;
  const localRoadGlowRaw = band(mpp, 30, 5, 0, 0);
  const [majorRoadGlowWeight, localRoadGlowWeight] = shareFamily([
    majorRoadGlowRaw,
    localRoadGlowRaw
  ]);

  // ── Additive detail ───────────────────────────────────────────────────────
  // The controlled increase of §10. None of these fades once resolved.
  const gate = nearFieldAltitudeGate(context.altitudeMeters);
  const streetLampRaw = logRamp(mpp, 1.5, 35);
  return {
    earthNightWeight,
    cityClusterWeight,
    majorRoadGlowWeight,
    localRoadGlowWeight,
    buildingProxyWeight,
    buildingAggregateWeight,
    floorWeight: logRamp(mpp, 3, 30),
    windowWeight: logRamp(mpp, 0.5, 35),
    streetLampWeight: Math.min(streetLampRaw, cruiseDetailCeiling(context.altitudeMeters)),
    // Traffic begins as aggregate corridor energy above cruise and resolves
    // into vehicles on descent. It deliberately is not altitude-gated: at
    // 38,000 ft / ~12 m/px it is already a principal sign of life.
    trafficWeight: logRamp(mpp, 5, 120),
    localLightInteractionWeight: logRamp(mpp, 0.15, 3.5) * gate
  };
}

/**
 * Relative luminous contribution of each representation.
 *
 * Deliberately *not* equal. A representation's coefficient rises as it gets
 * more local, because that is the physical claim being made: a resolved lit
 * facade genuinely puts more light on the screen than the cluster sprite that
 * approximated it, and §10 says that increase is wanted. What is forbidden is
 * the reverse — a handoff that costs the player light.
 *
 * These are visual tuning constants, but they are also the definition of the
 * envelope the descent test enforces, so they live here rather than in a
 * renderer.
 */
export const NIGHT_CIVILIZATION_ENERGY_COEFFICIENTS: Readonly<
  Record<keyof NightCivilizationWeights, number>
> = {
  earthNightWeight: 0.55,
  cityClusterWeight: 0.7,
  majorRoadGlowWeight: 0.55,
  localRoadGlowWeight: 0.65,
  buildingProxyWeight: 0.75,
  buildingAggregateWeight: 0.85,
  floorWeight: 0.55,
  windowWeight: 0.8,
  streetLampWeight: 0.35,
  trafficWeight: 0.3,
  localLightInteractionWeight: 0.25
};

/**
 * Total perceived civilization illumination for a weight set.
 *
 * The one number the whole ladder is answerable to. It must never decrease as
 * ground resolution improves — that is what "the city must not get darker on
 * descent" means operationally, and it is asserted continuously rather than at
 * a handful of sampled altitudes.
 */
export function perceivedCivilizationEnergy(weights: NightCivilizationWeights): number {
  let total = 0;
  for (const key of Object.keys(NIGHT_CIVILIZATION_ENERGY_COEFFICIENTS) as Array<
    keyof NightCivilizationWeights
  >) {
    total += NIGHT_CIVILIZATION_ENERGY_COEFFICIENTS[key] * weights[key];
  }
  return total;
}
