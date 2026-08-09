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
  /** Critical Mach number where wave drag begins to build. */
  machCritical: number;
  /** Static pitch stability, dCm/dα — negative is nose-down-with-alpha. */
  cmAlpha: number;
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
    machCritical: f22 ? 0.92 : swept ? 0.88 : 0.74,

    // ── Stability derivatives ────────────────────────────────────────────────
    // Signs here are the whole personality of the aeroplane. Negative `cmAlpha`
    // is longitudinal static stability: pitch up, and the tail generates a
    // restoring nose-down moment. Without it the aircraft diverges instead of
    // settling, which is exactly what "not stable enough" describes.
    cmAlpha: -0.62,
    cmQ: -14.0,
    cmElevator: f22 ? 1.62 : 1.45,

    clBeta: -0.11,
    clP: -0.52,
    clAileron: 0.19,

    cnBeta: 0.16,
    cnR: -0.24,
    cnRudder: 0.26,
    cnAileron: -0.018,

    cyBeta: -0.72,
    stallSpeed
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
