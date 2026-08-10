import * as THREE from "three";
import type { AircraftSpec } from "./AircraftData";
import { hasAircraftTag } from "./AircraftData";

/**
 * The physical airframe behind a catalogue entry.
 *
 * `AircraftSpec` is a *game* description — "speed 1800, turnRate 3.4" — and the
 * old model flew it literally, commanding pitch and turn rates directly. That
 * is why the aeroplane felt weightless and why nothing downstream of the stick
 * behaved like an aircraft: there was no mass to accelerate, no inertia to
 * overcome, and no moment to balance, so control response was identical at
 * 80 kt and Mach 1.5.
 *
 * This derives a coherent set of real quantities from those same numbers, so
 * the fifty-odd catalogue entries keep working without being re-authored, but
 * the simulation underneath integrates forces and torques instead of rates.
 */
export interface AirframeModel {
  /** Kilograms, at the reference (dry) weight. */
  mass: number;
  /** Principal moments of inertia about the body axes, kg·m². */
  inertia: THREE.Vector3;
  /** Reference wing area, m². */
  wingArea: number;
  /** Wing span, m. */
  span: number;
  /** Mean aerodynamic chord, m — the pitch moment reference length. */
  chord: number;
  /** Aspect ratio, span² / area. */
  aspectRatio: number;
  /** Oswald span efficiency, for induced drag. */
  oswald: number;
  /** Maximum dry thrust at sea level, newtons. */
  dryThrust: number;
  /** Multiplier on dry thrust at full reheat. */
  afterburnerRatio: number;
  /** Density-ratio exponent controlling altitude thrust lapse. */
  thrustLapseExponent: number;
  /** Inlet/ram recovery at high subsonic and supersonic speed. */
  ramThrustGain: number;
  /** Airframe-specific multiplier for the transonic wave-drag hump. */
  waveDragScale: number;
  /** Maximum integrated pitch-vectoring nozzle angle. */
  thrustVectorDegrees: number;
  /** Zero-lift drag coefficient in the clean configuration. */
  cd0: number;
  /** Lift-curve slope, per radian, in the linear region. */
  clAlpha: number;
  /** Lift coefficient at zero angle of attack. */
  cl0: number;
  /** Angle of attack where the wing stalls, radians. */
  stallAlpha: number;
  /**
   * Vortex-lift coefficient, per the Polhamus leading-edge-suction analogy.
   *
   * A highly swept wing with sharp leading-edge extensions does not simply
   * follow the linear lift curve until it stops. Well before the stall the flow
   * rolls up into stable leading-edge vortices whose low-pressure cores sit over
   * the upper surface and add lift *non-linearly* with alpha — which is why a
   * delta or a LERX fighter keeps generating usable lift at angles where a
   * straight wing has long since let go.
   *
   * Modelled as the `sin²α·cosα` term of the analogy. Zero on an airliner, whose
   * wing is doing no such thing.
   */
  vortexLift: number;
  /** Critical Mach number where wave drag begins to build. */
  machCritical: number;
  /**
   * Static pitch stability, dCm/dα — negative is nose-down-with-alpha.
   *
   * Positive on a relaxed-stability airframe: the centre of lift sits ahead of
   * the centre of gravity, so alpha is self-*amplifying* and the aircraft has
   * no natural trim point. That is not a bug to be corrected downstream; it is
   * the defining property of a modern fighter, and the reason it needs a flight
   * control system to be flyable at all. See `cmAlphaAugmented`.
   */
  cmAlpha: number;
  /**
   * The effective dCm/dα the stability augmentation synthesises, per radian.
   *
   * A relaxed-stability airframe is flown by a computer that continuously
   * manufactures the restoring moment the tail volume no longer provides. This
   * is the target it flies to — so with full augmentation the aeroplane handles
   * like a conventionally stable one, and as augmentation authority is removed
   * the real, divergent airframe is progressively exposed.
   *
   * Equal to `cmAlpha` on airframes that are already stable, which makes their
   * augmentation term identically zero and leaves them untouched.
   */
  cmAlphaAugmented: number;
  /**
   * dCm/dα once the flow is fully separated, per radian.
   *
   * Past the stall the wing stops being a wing and the centre of pressure walks
   * aft toward the flat-plate half-chord, which is stabilising regardless of
   * where the centre of gravity sits. Without this the relaxed airframe would
   * keep amplifying alpha at 90° and simply tumble; with it, a Cobra has a real
   * aerodynamic reason to stop pitching and come back down.
   */
  cmAlphaSeparated: number;
  /**
   * Rate-damping and weathercock derivatives the augmentation flies to.
   *
   * Same contract as `cmAlphaAugmented`: these are what the aircraft *appears*
   * to have with the computer in the loop, and each defaults to the airframe's
   * own value so the deficit — and therefore the whole augmentation — is exactly
   * zero on an aeroplane that was not designed around one. An agile airframe is
   * not sized for damping, so on the F-22 these are considerably stronger than
   * the bare values and the difference is what the stabiliser manufactures.
   */
  cmQAugmented: number;
  clPAugmented: number;
  cnRAugmented: number;
  cnBetaAugmented: number;
  /** Pitch damping, dCm/dq̂. */
  cmQ: number;
  /**
   * Elevator authority per unit of *pilot* command, positive nose-up.
   *
   * Note this is the opposite sign to the textbook `Cm_δe`, which is negative
   * because δe is measured as trailing-edge-down. The control input here is the
   * pilot's pull, so pulling back has to raise the nose.
   */
  cmElevator: number;
  /** Dihedral effect, dCl/dβ — negative rolls away from sideslip. */
  clBeta: number;
  /** Roll damping, dCl/dp̂. */
  clP: number;
  /**
   * Peak autorotative rolling moment once the wing is fully separated.
   *
   * ## Why a spin needs its own term, and why this is the whole of it
   *
   * Below the stall, roll rate is self-damping: the down-going wing meets the
   * relative wind at a higher local angle of attack, makes more lift, and pushes
   * the roll back. That is `clP`, and it is negative.
   *
   * Past the stall the same geometry produces the opposite answer. The
   * down-going wing's local alpha increase now takes it *further* past CL_max, so
   * it makes *less* lift than the up-going one and the roll is reinforced. The
   * aircraft is now a machine that converts its own rotation into more rotation,
   * and that — not a rudder input, not a key — is what a spin is.
   *
   * Modelled as a saturating term rather than a linear derivative, because it is
   * one physically. The autorotative moment peaks at a moderate roll rate and
   * falls away beyond it, while `clP`'s honest linear damping keeps growing. The
   * two therefore cross, and the crossing point is the steady spin rate — an
   * equilibrium the aircraft finds for itself, from its own coefficients, rather
   * than a number written down anywhere. Change the airframe and the spin rate
   * changes with it.
   */
  clPAuto: number;
  /**
   * Rolling moment from yaw rate, dCl/dr̂ — positive.
   *
   * In a yaw the outer wing travels faster, makes more lift, and rolls the
   * aircraft into the yaw. Ordinary flight barely notices it; it is one of the
   * two couplings that make a spin sustain itself, the other being `cnPAuto`.
   */
  clR: number;
  /**
   * Pro-spin yawing moment from roll rate once separated, positive.
   *
   * The other half of the coupling. The down-going stalled wing is also the
   * draggier one, so autorotation yaws the aircraft in the direction it is
   * rolling — which feeds sideslip, which feeds the roll. Together with
   * `clPAuto` this closes the loop that distinguishes a spin from a steep spiral:
   * a spiral is a normal, attached, over-banked turn, and no amount of it ever
   * becomes autorotative.
   */
  cnPAuto: number;
  /** Aileron roll authority. */
  clAileron: number;
  /** Weathercock stability, dCn/dβ — positive yaws into the relative wind. */
  cnBeta: number;
  /** Yaw damping, dCn/dr̂. */
  cnR: number;
  /** Rudder authority, positive: right rudder yaws the nose right. */
  cnRudder: number;
  /** Adverse yaw produced by aileron deflection. */
  cnAileron: number;
  /** Side-force from sideslip. */
  cyBeta: number;
  /** Stall speed in the landing configuration, m/s — drives Vr and approach. */
  stallSpeed: number;
  /**
   * Design limit load factor, g — what the airframe carries indefinitely.
   *
   * The F-22 is a +9.0 / −3.0 g aeroplane, and its real flight control system
   * limits to exactly that. This is *not* a control-law setting: it is a
   * property of the structure, and it is what Direct Law runs into once the
   * computer stops holding the pilot back.
   */
  limitLoad: number;
  /**
   * Ultimate load factor, g — where the structure actually fails.
   *
   * Aerospace convention is 1.5 × limit load, so 13.5 g for this airframe.
   * Between the two the aircraft survives but is permanently deformed; past it
   * it comes apart. The margin is not a safety cushion the pilot may spend
   * freely — it exists so that a limit-load case with manufacturing tolerance
   * and fatigue still holds.
   */
  ultimateLoad: number;
}

/** Sea-level density, for sizing the wing against the quoted stall speed. */
const RHO_SEA_LEVEL = 1.225;
const GRAVITY = 9.81;

/**
 * Wing loading in kg/m², by aircraft class.
 *
 * This is the single number that most determines how an aeroplane feels. A
 * fighter sits near 350, an airliner near 600, a light trainer near 120 — and
 * once wing loading and thrust-to-weight are right, turn rate, stall speed and
 * climb performance all fall out of the physics rather than being dialled in.
 */
function wingLoadingFor(spec: AircraftSpec): number {
  if (hasAircraftTag(spec, "airliner")) return 600;
  if (hasAircraftTag(spec, "cargo")) return 520;
  if (hasAircraftTag(spec, "tanker")) return 560;
  if (hasAircraftTag(spec, "bomber")) return 480;
  if (hasAircraftTag(spec, "spy")) return 330;
  if (hasAircraftTag(spec, "training")) return 150;
  return 340;
}

/** Aspect ratio: long thin wings for endurance, short stubby ones for agility. */
function aspectRatioFor(spec: AircraftSpec): number {
  if (hasAircraftTag(spec, "spy")) return 10.6;
  if (hasAircraftTag(spec, "airliner") || hasAircraftTag(spec, "cargo")) return 9.0;
  if (hasAircraftTag(spec, "tanker")) return 8.4;
  if (hasAircraftTag(spec, "bomber")) return 7.0;
  if (hasAircraftTag(spec, "training")) return 6.4;
  return 3.4;
}

/**
 * Build the physical airframe for a catalogue entry.
 *
 * `scale` sets the size, and mass follows the cube of it while area follows the
 * square — the square-cube law is what makes a large aeroplane feel heavy and
 * slow to rotate rather than just being a bigger model of a small one.
 */
export function buildAirframe(spec: AircraftSpec): AirframeModel {
  const scale = Math.max(0.2, spec.scale);
  const f22 = spec.id === "f-22-raptor";
  const wingLoading = wingLoadingFor(spec);

  // Size the wing off the model's physical extent, then let wing loading fix
  // the mass. Doing it in this order keeps area and span consistent with the
  // mesh the player sees.
  // The F-22 is the sole active aircraft and has authoritative published
  // dimensions. Other catalogue entries retain the coherent class derivation
  // for tests/future reactivation.
  const wingArea = f22 ? 78.04 : 26 * scale * scale;
  const mass = f22 ? 19_700 : wingArea * wingLoading;
  const span = f22 ? 13.6 : Math.sqrt(aspectRatioFor(spec) * wingArea);
  const aspectRatio = span * span / wingArea;
  const chord = wingArea / span;

  // A slender-body approximation: roll is cheap because mass sits close to the
  // roll axis, yaw is the most expensive because it swings both wings and the
  // fuselage. These ratios are what give each axis its own distinct response.
  const referenceInertia = mass * chord * chord;
  const inertia = new THREE.Vector3(
    referenceInertia * 1.35, // pitch, about the lateral axis
    referenceInertia * 2.05, // yaw, about the vertical axis
    referenceInertia * 0.42 // roll, about the longitudinal axis
  );

  // `spec.speed` is metres/second. The previous 1,200 threshold accidentally
  // classified every fighter as subsonic and disabled swept-wing/reheat data.
  const supersonic = spec.speed >= 300;
  const swept = supersonic || hasAircraftTag(spec, "bomber");

  // Thrust from the quoted acceleration rating, held inside a believable
  // thrust-to-weight band for the class.
  const thrustToWeight = THREE.MathUtils.clamp(
    spec.acceleration / 105,
    hasAircraftTag(spec, "airliner") || hasAircraftTag(spec, "cargo") ? 0.25 : 0.55,
    1.15
  );

  // Swept wings trade lift-curve slope for drag rise resistance: shallower
  // lift response, higher stall alpha, much later wave drag.
  const clAlpha = swept ? 3.6 : 5.2;
  const stallAlpha = f22 ? 0.52 : swept ? 0.38 : 0.28;

  // Stall speed follows from wing loading and maximum lift, which is what makes
  // approach speeds differ between an airliner and a trainer without either
  // being hand-tuned. CLmax includes a nominal high-lift device contribution.
  const clMaxLanding = (cl0For(spec) + clAlpha * stallAlpha) * 1.35;
  const stallSpeed = Math.sqrt(
    (2 * mass * GRAVITY) / (RHO_SEA_LEVEL * wingArea * Math.max(0.6, clMaxLanding))
  );

  return {
    mass,
    inertia,
    wingArea,
    span,
    chord,
    aspectRatio,
    oswald: f22 ? 0.74 : swept ? 0.72 : 0.82,
    // Two F119s: public 35,000-lbf class each in reheat. Dry thrust is tuned to
    // the documented >Mach 1.5 supercruise envelope, not an arcade boost.
    dryThrust: f22 ? 232_000 : mass * GRAVITY * thrustToWeight,
    afterburnerRatio: f22 ? 311_380 / 232_000 : supersonic ? 2.35 : 1.5,
    thrustLapseExponent: f22 ? 0.42 : 0.7,
    // Efficient F-22 inlets recover part of the high-altitude lapse as ram
    // pressure rises. Static thrust remains the published 35,000-lbf class;
    // this only shapes installed thrust once the aircraft is already moving.
    ramThrustGain: f22 ? 0.42 : supersonic ? 0.08 : 0,
    waveDragScale: f22 ? 0.4 : 1,
    thrustVectorDegrees: f22 ? 20 : 0,
    cd0: f22 ? 0.0135 : hasAircraftTag(spec, "stealth") ? 0.019 : swept ? 0.022 : 0.026,
    clAlpha,
    cl0: cl0For(spec),
    stallAlpha,
    // Sharp-edged, highly swept planforms roll up strong leading-edge vortices;
    // a high-aspect-ratio airliner wing does not.
    vortexLift: f22 ? 0.9 : hasAircraftTag(spec, "airliner") || hasAircraftTag(spec, "cargo")
      ? 0
      : swept ? 0.45 : 0.12,
    machCritical: f22 ? 0.92 : swept ? 0.88 : 0.74,

    // ── Stability derivatives ────────────────────────────────────────────────
    // Signs here are the whole personality of the aeroplane. Negative `cmAlpha`
    // is longitudinal static stability: pitch up, and the tail generates a
    // restoring nose-down moment.
    //
    // The F-22 is the exception, and deliberately so. A relaxed-stability
    // fighter carries its centre of gravity *behind* the aerodynamic centre, so
    // alpha amplifies itself and the airframe has no trim point to settle into.
    // Flying it is the flight-control system's job, which is the entire reason
    // Normal Law and Direct Law can feel like different aircraft without the
    // aerodynamics changing between them: Normal Law manufactures the missing
    // stability (`cmAlphaAugmented`), Direct Law hands most of it back.
    //
    // +0.55 is calibrated behaviourally rather than copied from a number found
    // online — see tests/unit/relaxedStability.test.ts. Unaugmented at 10,000 ft
    // and 300 kt, a 1° disturbance takes about three seconds to become a visible
    // attitude error, five to need real correction and eight to become a
    // departure: fast enough that hands-off is untenable, slow enough that the
    // pilot has time to see it coming and do something.
    //
    // Note what this is *not*: it is not a published static margin. Taken
    // literally the value implies a considerably more relaxed airframe than the
    // real aircraft, because the divergence has to be perceptible at the
    // timescale a player reacts on and through a keyboard. The behaviour is the
    // specification; the coefficient is the free variable.
    //
    // Two consequences fall out of the physics for free, and both are wanted:
    // divergence rate scales with dynamic pressure, so the same neglect that is
    // survivable at 150 kt is a departure inside four seconds at 600 kt.
    cmAlpha: f22 ? 0.55 : -0.62,
    cmAlphaAugmented: f22 ? -0.62 : -0.62,
    // Flat-plate behaviour is stabilising whatever the centre of gravity is
    // doing, so every airframe converges on the same value once separated.
    // Deliberately equal to the conventional stable figure rather than something
    // stronger: this exists to stop the relaxed airframe amplifying alpha for
    // ever, not to drag the nose out of a manoeuvre. Pushed to -0.85 it also
    // capped the attainable post-stall alpha below the Cobra, on every aircraft
    // in the catalogue.
    cmAlphaSeparated: -0.62,
    cmQ: -14.0,
    // Augmented damping, and only where there is something to augment. Every
    // non-F-22 entry sets these equal to its own derivatives, which makes the
    // stabiliser identically zero and leaves the rest of the catalogue flying
    // exactly as it did before the layer existed.
    cmQAugmented: f22 ? -40 : -14.0,
    clPAugmented: f22 ? -1.4 : -0.52,
    cnRAugmented: f22 ? -0.8 : -0.24,
    cnBetaAugmented: f22 ? 0.42 : 0.16,
    cmElevator: f22 ? 1.62 : 1.45,

    clBeta: -0.11,
    clP: -0.52,
    // Sized against `clAileron` rather than picked in isolation: at its peak the
    // autorotative moment is roughly half of full aileron, so opposite stick can
    // still fight a developing departure but cannot simply cancel one — which is
    // why the standard recovery is rudder and unloading, not aileron.
    clPAuto: 0.09,
    clR: 0.1,
    cnPAuto: 0.035,
    clAileron: 0.19,

    cnBeta: 0.16,
    cnR: -0.24,
    cnRudder: 0.26,
    cnAileron: -0.018,

    cyBeta: -0.72,
    stallSpeed,
    // Fighters are built to +9 g; a swept-wing type of the previous generation
    // to around 7.5; transports and airliners to 2.5–4.4 under FAR 25.
    limitLoad: f22 ? 9 : swept ? 7.5 : 4.4,
    ultimateLoad: (f22 ? 9 : swept ? 7.5 : 4.4) * 1.5
  };
}

const airframeCache = new Map<string, AirframeModel>();

/**
 * `buildAirframe`, memoised per spec.
 *
 * The derivation is not cheap, and — more importantly — the gear layout and any
 * other per-airframe data are cached against the returned object's identity. A
 * single shared instance per spec keeps the visual model and the physics
 * agreeing on one set of dimensions rather than two equal-but-separate copies.
 */
export function airframeFor(spec: AircraftSpec): AirframeModel {
  let airframe = airframeCache.get(spec.id);
  if (!airframe) {
    airframe = buildAirframe(spec);
    airframeCache.set(spec.id, airframe);
  }
  return airframe;
}

/** Cambered wings carry a little lift at zero alpha; symmetric ones do not. */
function cl0For(spec: AircraftSpec): number {
  if (hasAircraftTag(spec, "airliner") || hasAircraftTag(spec, "cargo")) return 0.22;
  return 0.08;
}
