import * as THREE from "three";
import { BODY_FORWARD, BODY_RIGHT, BODY_UP, type FlightState } from "./FlightDynamics";
import type { ControlTelemetry } from "./FlyByWire";
import type { EffectorState } from "./control/EffectorDynamics";
import { surfaceEffectiveness, type SurfaceEffectiveness } from "./control/ControlAllocator";
import { airframeFor, type AirframeModel } from "./AeroModel";
import type { AircraftSpec } from "./AircraftData";

/**
 * One description of what the aircraft is doing, that everything else reads.
 *
 * ## Why this exists
 *
 * The stunt detector had its own idea of what "level" meant. The camera had its
 * own idea of how aggressive the manoeuvre was. The tutorial had a third, the
 * telemetry panel a fourth, and each of them recomputed alpha thresholds, rate
 * magnitudes and energy from the raw flight state in slightly different ways.
 * The consequences were not subtle: the camera could be in "spin framing" while
 * the detector had not called a spin, and the tutorial could be congratulating
 * the player on a recovery the scorer did not believe in.
 *
 * This is the single derived reading, produced once per frame from the
 * authoritative simulation state, that all of them consume. It is emphatically
 * **not a second physics model** — every field here is either copied from the
 * flight state and the control law, or is one line of arithmetic on them. It
 * computes nothing the simulation has not already decided.
 *
 * ## What it is used for
 *
 * `StuntDetector` classifies manoeuvres from it. `ManeuverCameraDirector` frames
 * shots from it. The flight school grades from it, the telemetry panel prints
 * it, and the HUD reads from it. None of them look at the keyboard — which is
 * the whole point, and the reason a key combination cannot select a manoeuvre,
 * a camera or a score.
 */

/** Who currently holds a manoeuvre session. */
export type ManeuverSource = "player" | "training" | "zen";

/**
 * The regime the aircraft is being flown in.
 *
 * Affects scoring and how the tutorial describes what happened. It never
 * affects classification: the trajectory decides what the manoeuvre *was*.
 */
export type ManeuverRegime =
  | "assisted"
  | "realistic"
  | "fighter-turn"
  | "break"
  | "direct";

/** How far into a loss of control the aircraft currently is. */
export type DepartureState =
  | "attached"
  | "high-alpha"
  | "departed"
  | "spinning"
  | "tumbling"
  | "recovering";

export interface ManeuverContext {
  source: ManeuverSource;
  regime: ManeuverRegime;
  /** True while a manoeuvre session is open. */
  active: boolean;
  /** Increments per session, so consumers can tell one apart from the next. */
  sessionId: number;
}

/**
 * Everything a consumer could want to know, in one flat readonly object.
 *
 * Flat and mutable-in-place on purpose: this is rebuilt every frame at 60 Hz and
 * read by four or five systems, so it is one long-lived object that is updated
 * rather than an allocation per frame.
 */
export interface ManeuverStateSnapshot {
  // ── Attitude ─────────────────────────────────────────────────────────────
  /** Compass heading, radians, 0 = north. */
  heading: number;
  /** Nose elevation above the horizon, radians. */
  pitchAttitude: number;
  /** Bank, radians, positive right-wing-down. */
  bank: number;
  /** True while the aircraft is the right way up. */
  upright: boolean;
  /** True while the wings are within ~13° of vertical. */
  knifeEdge: boolean;

  // ── Velocity ─────────────────────────────────────────────────────────────
  /** True airspeed, m/s. */
  airspeed: number;
  /** Equivalent airspeed, m/s — what the wing and the pilot actually feel. */
  equivalentAirspeed: number;
  /** Ground speed, m/s. */
  groundSpeed: number;
  /** Vertical speed, m/s. */
  verticalSpeed: number;
  /** Flight-path angle, radians, positive climbing. */
  flightPathAngle: number;
  /**
   * Angle between where the nose points and where the aircraft is going, rad.
   *
   * The single most important number for reading a high-alpha manoeuvre. In
   * ordinary flight it is a few degrees; in a Cobra it approaches a right angle,
   * and that divergence *is* the manoeuvre — which is why the camera has to show
   * both directions at once rather than sitting behind the nose.
   */
  flightPathDivergence: number;

  // ── Flow ─────────────────────────────────────────────────────────────────
  mach: number;
  /** Dynamic pressure, Pa. */
  dynamicPressure: number;
  /** Angle of attack, radians. */
  alpha: number;
  /** Sideslip, radians. */
  beta: number;
  /** True past the stall angle. */
  stalled: boolean;
  /** 0..1 how separated the flow over the wing is. */
  separation: number;
  /** Per-surface-group control effectiveness, 0..1. */
  surfaces: SurfaceEffectiveness;

  // ── Rotation ─────────────────────────────────────────────────────────────
  /** Rates in the pilot's sense, rad/s: nose-up, right-wing-down, nose-right. */
  pitchRate: number;
  rollRate: number;
  yawRate: number;
  /** Magnitude of the total angular velocity, rad/s. */
  rateMagnitude: number;

  // ── Load and energy ──────────────────────────────────────────────────────
  loadFactor: number;
  /** Specific energy, m — altitude plus the height the speed is worth. */
  specificEnergy: number;
  /** Rate of change of specific energy, m/s. Negative is bleeding. */
  energyTrend: number;
  /** Rate of change of airspeed, m/s². */
  speedTrend: number;
  /** Rate of change of altitude, m/s. */
  altitudeTrend: number;

  // ── Propulsion ───────────────────────────────────────────────────────────
  throttle: number;
  afterburner: boolean;
  /** 0..1 reheat spool state. */
  afterburnerLevel: number;
  /** 0..1 share of the pitch axis carried by the nozzles. */
  thrustVectorShare: number;
  /** -1..1 nozzle deflection. */
  nozzlePitch: number;

  // ── Control state ────────────────────────────────────────────────────────
  /** The pilot's shaped demands, as the control law received them. */
  commandPitch: number;
  commandRoll: number;
  commandYaw: number;
  commandTurn: number;
  /** True while B is held. */
  brakeHeld: boolean;
  /** True while Shift is held. */
  directHeld: boolean;
  /** 0..1 crossfade into the manoeuvre law. */
  directBlend: number;
  /** 0..1 how much of the aircraft the A/D turn director is asking for. */
  turnIntensity: number;
  /** Bank the turn director is commanding, radians. */
  turnBankTarget: number;
  /** 0..1 measured Break demand — B *with* a manoeuvre, not B alone. */
  breakDemand: number;
  /** Where the speed brake actually is, 0..1. */
  speedBrake: number;
  /** 0..1 energy the aircraft is carrying above what it can turn with. */
  energySurplus: number;
  /** The control law that actually flew the last frame. */
  law: ControlTelemetry["law"];

  // ── Augmentation and effectors ───────────────────────────────────────────
  sasPitch: number;
  sasRoll: number;
  sasYaw: number;
  /** 0..1 how hard each protection is currently intervening. */
  alphaProtection: number;
  gProtection: number;
  bankProtection: number;
  effectors: Readonly<EffectorState>;

  // ── Environment ──────────────────────────────────────────────────────────
  /** Altitude above mean sea level, m. */
  altitudeMSL: number;
  /** Height above terrain, m. */
  altitudeAGL: number;
  onGround: boolean;
  crashed: boolean;

  // ── Manoeuvre state ──────────────────────────────────────────────────────
  context: ManeuverContext;
  departure: DepartureState;
  /**
   * 0..1 how deep the loss of control is.
   *
   * Continuous, because everything downstream of it — camera framing, tutorial
   * prompts, scoring — has to be continuous too. A camera that switches shot on
   * the frame a boolean flips is the thing this replaces.
   */
  departureSeverity: number;
  /** 0..1 confidence that the rotation is genuine autorotation. */
  spinSeverity: number;
  /** Sign of the rotation: +1 right, −1 left, 0 none. */
  spinDirection: number;
  /** 0..1 how chaotic and multi-axis the rotation is. */
  tumbleSeverity: number;
  /** 0..1 how far through a recovery from a departure the aircraft is. */
  recovery: number;
}

const ISA_SEA_LEVEL_DENSITY = 1.225;
const GRAVITY = 9.81;

export function createManeuverSnapshot(): ManeuverStateSnapshot {
  return {
    heading: 0,
    pitchAttitude: 0,
    bank: 0,
    upright: true,
    knifeEdge: false,
    airspeed: 0,
    equivalentAirspeed: 0,
    groundSpeed: 0,
    verticalSpeed: 0,
    flightPathAngle: 0,
    flightPathDivergence: 0,
    mach: 0,
    dynamicPressure: 0,
    alpha: 0,
    beta: 0,
    stalled: false,
    separation: 0,
    surfaces: { flaperon: 1, stabilator: 1, rudder: 1 },
    pitchRate: 0,
    rollRate: 0,
    yawRate: 0,
    rateMagnitude: 0,
    loadFactor: 1,
    specificEnergy: 0,
    energyTrend: 0,
    speedTrend: 0,
    altitudeTrend: 0,
    throttle: 0,
    afterburner: false,
    afterburnerLevel: 0,
    thrustVectorShare: 0,
    nozzlePitch: 0,
    commandPitch: 0,
    commandRoll: 0,
    commandYaw: 0,
    commandTurn: 0,
    brakeHeld: false,
    directHeld: false,
    directBlend: 0,
    turnIntensity: 0,
    turnBankTarget: 0,
    breakDemand: 0,
    speedBrake: 0,
    energySurplus: 0,
    law: "assisted",
    sasPitch: 0,
    sasRoll: 0,
    sasYaw: 0,
    alphaProtection: 0,
    gProtection: 0,
    bankProtection: 0,
    effectors: {
      stabilatorLeft: 0,
      stabilatorRight: 0,
      flaperonLeft: 0,
      flaperonRight: 0,
      rudderLeft: 0,
      rudderRight: 0,
      nozzlePitch: 0
    },
    altitudeMSL: 0,
    altitudeAGL: 0,
    onGround: true,
    crashed: false,
    context: { source: "player", regime: "assisted", active: false, sessionId: 0 },
    departure: "attached",
    departureSeverity: 0,
    spinSeverity: 0,
    spinDirection: 0,
    tumbleSeverity: 0,
    recovery: 0
  };
}

/** What the observer needs beyond the flight state and the control telemetry. */
export interface ManeuverObservation {
  /** The pilot's shaped demands, exactly as the control law received them. */
  command: { pitch: number; roll: number; yaw: number; turn: number };
  brakeHeld: boolean;
  directHeld: boolean;
  altitudeMSL: number;
  altitudeAGL: number;
  source: ManeuverSource;
  /** True while a manoeuvre session is open; see `StuntDetector`. */
  sessionActive: boolean;
  sessionId: number;
}

/**
 * Watches the simulation and maintains the snapshot.
 *
 * Stateful only where a *trend* is needed — energy, speed and altitude rates,
 * and the hysteresis that keeps the departure classification from flickering.
 * Everything else is read straight through.
 */
export class ManeuverObserver {
  private readonly snapshot = createManeuverSnapshot();
  private readonly forward = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly velocityDirection = new THREE.Vector3();

  private lastEnergy = 0;
  private lastSpeed = 0;
  private lastAltitude = 0;
  private seeded = false;
  /** Smoothed severities, so nothing downstream ever sees a step. */
  private departureSeverity = 0;
  private spinSeverity = 0;
  private tumbleSeverity = 0;
  private recovery = 0;
  /** Peak spin severity of the current excursion, for the recovery measure. */
  private spinPeak = 0;

  get state(): Readonly<ManeuverStateSnapshot> {
    return this.snapshot;
  }

  reset(): void {
    this.seeded = false;
    this.departureSeverity = 0;
    this.spinSeverity = 0;
    this.tumbleSeverity = 0;
    this.recovery = 0;
    this.spinPeak = 0;
  }

  update(
    state: FlightState,
    spec: AircraftSpec,
    telemetry: Readonly<ControlTelemetry>,
    observation: ManeuverObservation,
    dt: number
  ): Readonly<ManeuverStateSnapshot> {
    const snapshot = this.snapshot;
    const airframe = airframeFor(spec);

    this.forward.copy(BODY_FORWARD).applyQuaternion(state.orientation);
    this.up.copy(BODY_UP).applyQuaternion(state.orientation);
    this.right.copy(BODY_RIGHT).applyQuaternion(state.orientation);

    // ── Attitude ─────────────────────────────────────────────────────────
    snapshot.heading = Math.atan2(-this.forward.x, this.forward.z);
    snapshot.pitchAttitude = Math.asin(THREE.MathUtils.clamp(this.forward.y, -1, 1));
    snapshot.bank = Math.atan2(-this.right.y, this.up.y);
    snapshot.upright = this.up.y > 0;
    snapshot.knifeEdge = Math.abs(this.up.y) < 0.22 && Math.abs(this.forward.y) < 0.5;

    // ── Velocity ─────────────────────────────────────────────────────────
    const speed = state.velocity.length();
    snapshot.airspeed = state.airspeed;
    snapshot.groundSpeed = Math.hypot(state.velocity.x, state.velocity.z);
    snapshot.verticalSpeed = state.velocity.y;
    snapshot.flightPathAngle = speed > 0.5
      ? Math.atan2(state.velocity.y, Math.max(1e-3, snapshot.groundSpeed))
      : 0;
    // EAS from q̄ rather than from a density lookup, so it is exactly consistent
    // with the pressure the aerodynamics actually used this frame.
    snapshot.equivalentAirspeed = Math.sqrt(
      Math.max(0, 2 * state.dynamicPressure) / ISA_SEA_LEVEL_DENSITY
    );

    if (speed > 1) {
      this.velocityDirection.copy(state.velocity).divideScalar(speed);
      snapshot.flightPathDivergence = Math.acos(
        THREE.MathUtils.clamp(this.velocityDirection.dot(this.forward), -1, 1)
      );
    } else {
      snapshot.flightPathDivergence = 0;
    }

    // ── Flow ─────────────────────────────────────────────────────────────
    snapshot.mach = state.mach;
    snapshot.dynamicPressure = state.dynamicPressure;
    snapshot.alpha = state.alpha;
    snapshot.beta = state.beta;
    snapshot.stalled = state.stalled;
    snapshot.separation = THREE.MathUtils.smoothstep(
      Math.abs(state.alpha),
      airframe.stallAlpha,
      airframe.stallAlpha + 0.18
    );
    snapshot.surfaces = surfaceEffectiveness(state.alpha, airframe);

    // ── Rotation, in the pilot's sense ───────────────────────────────────
    snapshot.pitchRate = -state.angularVelocity.x;
    snapshot.rollRate = state.angularVelocity.z;
    snapshot.yawRate = -state.angularVelocity.y;
    snapshot.rateMagnitude = state.angularVelocity.length();

    // ── Load and energy ──────────────────────────────────────────────────
    snapshot.loadFactor = state.gForce;
    const altitude = observation.altitudeMSL;
    const energy = altitude + (state.airspeed * state.airspeed) / (2 * GRAVITY);
    if (!this.seeded || dt <= 0) {
      this.lastEnergy = energy;
      this.lastSpeed = state.airspeed;
      this.lastAltitude = altitude;
      this.seeded = true;
      snapshot.energyTrend = 0;
      snapshot.speedTrend = 0;
      snapshot.altitudeTrend = 0;
    } else {
      // Lightly smoothed: these are read by the tutorial and the camera, and a
      // raw per-frame difference is noise rather than a trend.
      const blend = 1 - Math.exp(-2.5 * dt);
      snapshot.energyTrend += ((energy - this.lastEnergy) / dt - snapshot.energyTrend) * blend;
      snapshot.speedTrend += ((state.airspeed - this.lastSpeed) / dt - snapshot.speedTrend) * blend;
      snapshot.altitudeTrend += ((altitude - this.lastAltitude) / dt - snapshot.altitudeTrend) * blend;
      this.lastEnergy = energy;
      this.lastSpeed = state.airspeed;
      this.lastAltitude = altitude;
    }
    snapshot.specificEnergy = energy;

    // ── Propulsion ───────────────────────────────────────────────────────
    snapshot.throttle = state.throttle;
    snapshot.afterburner = state.boost;
    snapshot.afterburnerLevel = state.afterburnerLevel;
    snapshot.thrustVectorShare = telemetry.thrustVectorShare;
    snapshot.nozzlePitch = telemetry.effectors.nozzlePitch;

    // ── Control state ────────────────────────────────────────────────────
    snapshot.commandPitch = observation.command.pitch;
    snapshot.commandRoll = observation.command.roll;
    snapshot.commandYaw = observation.command.yaw;
    snapshot.commandTurn = observation.command.turn;
    snapshot.brakeHeld = observation.brakeHeld;
    snapshot.directHeld = observation.directHeld;
    snapshot.directBlend = telemetry.directBlend;
    snapshot.turnIntensity = telemetry.turnIntensity;
    snapshot.turnBankTarget = telemetry.turnBankTarget;
    snapshot.breakDemand = telemetry.breakDemand;
    snapshot.speedBrake = telemetry.speedBrake;
    snapshot.energySurplus = telemetry.energySurplus;
    snapshot.law = telemetry.law;

    snapshot.sasPitch = telemetry.sasPitch;
    snapshot.sasRoll = telemetry.sasRoll;
    snapshot.sasYaw = telemetry.sasYaw;
    snapshot.alphaProtection = telemetry.alphaProtection;
    snapshot.gProtection = telemetry.gProtection;
    snapshot.bankProtection = telemetry.bankProtection;
    snapshot.effectors = telemetry.effectors;

    snapshot.altitudeMSL = altitude;
    snapshot.altitudeAGL = observation.altitudeAGL;
    snapshot.onGround = state.landed;
    snapshot.crashed = state.crashed;

    // ── Regime ───────────────────────────────────────────────────────────
    // Reported in order of how much of the aircraft each one is holding, so a
    // Break flown under Direct Law reads as Direct — which is what it is.
    snapshot.context.source = observation.source;
    snapshot.context.active = observation.sessionActive;
    snapshot.context.sessionId = observation.sessionId;
    snapshot.context.regime = telemetry.directBlend > 0.5
      ? "direct"
      : telemetry.breakDemand > 0.15
        ? "break"
        : telemetry.turnIntensity > 0.1
          ? "fighter-turn"
          : telemetry.law === "realistic"
            ? "realistic"
            : "assisted";

    this.classifyDeparture(state, airframe, dt, snapshot);
    return snapshot;
  }

  /**
   * Refresh the session fields after the manoeuvre authority has been decided.
   *
   * The snapshot is *measured truth* and must be built after the physics step;
   * the session claim depends on measurements in that same snapshot, so it can
   * only be decided afterwards. Reading `StuntDetector.scoring` while building
   * the snapshot therefore reported the previous frame's session — which meant
   * the first frame of every manoeuvre was recorded as unclaimed, and the frame
   * after the last one as still open. Writing the two fields back here keeps
   * one canonical snapshot per frame without introducing a circular dependency
   * between the observer and the detector.
   */
  applySession(active: boolean, sessionId: number): Readonly<ManeuverStateSnapshot> {
    this.snapshot.context.active = active;
    this.snapshot.context.sessionId = sessionId;
    return this.snapshot;
  }

  /**
   * Decide how departed the aircraft is — from measured motion only.
   *
   * ## Why every test here is a conjunction
   *
   * The tempting implementation is `yawRate > threshold ⇒ spin`, and it is wrong
   * in every direction. A coordinated 8 g turn has a large yaw rate and is not a
   * spin. A steep spiral has a large yaw rate, a large roll angle and a large
   * descent rate, and is not a spin either — it is an ordinary attached turn that
   * has got away from the pilot, and the recovery is completely different. A
   * Cobra reaches 70° of alpha with no rotation at all and is not a spin.
   *
   * What actually distinguishes a spin is that the wing is *separated* and the
   * rotation is *autorotative* — sustained, coupled between roll and yaw, with
   * the energy going into the rotation rather than into the flight path. All of
   * those have to hold at once, which is what the product below says.
   */
  private classifyDeparture(
    state: FlightState,
    airframe: AirframeModel,
    dt: number,
    snapshot: ManeuverStateSnapshot
  ): void {
    const stallAlpha = airframe.stallAlpha;
    if (state.landed) {
      this.departureSeverity = 0;
      this.spinSeverity = 0;
      this.tumbleSeverity = 0;
      this.spinPeak = 0;
      this.recovery = 0;
      snapshot.departure = "attached";
      snapshot.departureSeverity = 0;
      snapshot.spinSeverity = 0;
      snapshot.spinDirection = 0;
      snapshot.tumbleSeverity = 0;
      snapshot.recovery = 0;
      return;
    }

    const alphaRatio = Math.abs(state.alpha) / Math.max(0.05, stallAlpha);
    const separated = THREE.MathUtils.smoothstep(alphaRatio, 1.0, 1.5);
    const slipping = THREE.MathUtils.smoothstep(Math.abs(state.beta), 0.2, 0.55);
    const rotating = THREE.MathUtils.smoothstep(snapshot.rateMagnitude, 0.7, 2.2);

    // A departure is separated flow *and* rotation the pilot is not choosing.
    const departureTarget = separated * Math.max(slipping, rotating);

    // A spin adds two more conditions. The rotation has to be sustained about
    // the yaw axis specifically — a rolling departure is not a spin — and the
    // aircraft has to be descending with its energy going nowhere useful.
    const yawDominant = THREE.MathUtils.smoothstep(
      Math.abs(snapshot.yawRate),
      0.5,
      1.6
    );
    const descending = THREE.MathUtils.smoothstep(-state.velocity.y, 15, 60);
    // Low forward energy. A spin happens at the bottom of the envelope; a fast,
    // energetic rotation is a rolling manoeuvre, however violent.
    //
    // Scaled from *this* airframe's stall speed rather than from an absolute
    // 90 m/s. The literal was tuned for the F-22 and quietly encoded it: on a
    // heavier, slower aeroplane 90 m/s is below the stall, so the classifier
    // would have refused to call a spin at any speed it could actually spin at,
    // and on a lighter one it would have called ordinary slow flight a spin.
    // A spin lives between about the stall and roughly manoeuvring speed, and
    // both of those are properties of the wing.
    // The old literals — 90 m/s and 260 m/s — are exactly 2.3 and 6.6 times
    // this airframe's stall speed, so the band is preserved for the F-22 and
    // now moves with the wing for everything else.
    const stallSpeed = Math.max(20, airframe.stallSpeed);
    const lowEnergy = 1 - THREE.MathUtils.smoothstep(
      state.airspeed,
      stallSpeed * 2.3,
      stallSpeed * 6.6
    );
    const spinTarget = separated * yawDominant * descending * Math.max(lowEnergy, 0.25);

    // A tumble is chaotic rotation on several axes at once, with no single one
    // dominating — the falling-leaf and end-over-end cases.
    const axes = [
      Math.abs(snapshot.pitchRate),
      Math.abs(snapshot.rollRate),
      Math.abs(snapshot.yawRate)
    ].sort((a, b) => b - a);
    const multiAxis = axes[0] > 0.3 ? THREE.MathUtils.clamp(axes[1] / axes[0], 0, 1) : 0;
    const tumbleTarget = separated
      * THREE.MathUtils.smoothstep(snapshot.rateMagnitude, 1.6, 4.5)
      * multiAxis;

    // Asymmetric smoothing throughout: a departure arrives quickly because it
    // genuinely does, and leaves slowly because a still-rotating aeroplane that
    // has dipped below a threshold for a tenth of a second has not recovered.
    this.departureSeverity = approachAsym(this.departureSeverity, departureTarget, 4.5, 1.1, dt);
    this.spinSeverity = approachAsym(this.spinSeverity, spinTarget, 2.2, 0.8, dt);
    this.tumbleSeverity = approachAsym(this.tumbleSeverity, tumbleTarget, 3.5, 1.0, dt);

    this.spinPeak = Math.max(this.spinPeak * (1 - dt * 0.08), this.spinSeverity);

    // ── Recovery ─────────────────────────────────────────────────────────
    // Only meaningful if something was lost in the first place, and only earned
    // once the aircraft is genuinely flying again: attached, rotation arrested,
    // and the right way up. Speed coming back is what turns "no longer spinning"
    // into "flying".
    const wasLost = this.spinPeak > 0.35 || this.departureSeverity > 0.001;
    const flyingAgain =
      (1 - separated)
      * (1 - THREE.MathUtils.smoothstep(snapshot.rateMagnitude, 0.35, 1.1))
      * (snapshot.upright ? 1 : 0.25);
    this.recovery = wasLost
      ? approachAsym(this.recovery, flyingAgain, 1.6, 2.4, dt)
      : 0;

    snapshot.departureSeverity = this.departureSeverity;
    snapshot.spinSeverity = this.spinSeverity;
    snapshot.tumbleSeverity = this.tumbleSeverity;
    snapshot.recovery = this.recovery;
    snapshot.spinDirection = this.spinSeverity > 0.2 ? Math.sign(snapshot.yawRate) : 0;

    snapshot.departure = this.spinSeverity > 0.5
      ? "spinning"
      : this.tumbleSeverity > 0.45
        ? "tumbling"
        : this.departureSeverity > 0.4
          ? "departed"
          : this.recovery > 0.05 && this.recovery < 0.9
            ? "recovering"
            : separated > 0.35
              ? "high-alpha"
              : "attached";
  }
}

/** Exponential approach with separate rise and fall rates. */
function approachAsym(
  current: number,
  target: number,
  riseRate: number,
  fallRate: number,
  dt: number
): number {
  if (!(dt > 0)) return current;
  const rate = target > current ? riseRate : fallRate;
  return current + (target - current) * (1 - Math.exp(-rate * dt));
}
