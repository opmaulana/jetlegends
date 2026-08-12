import * as THREE from "three";
import { findRunway } from "../world/airport/AirportRegistry";
import type { AircraftSpec } from "./AircraftData";
import { getAtmosphericState } from "../world/AtmosphereModel";
import { RcsController } from "./RcsController";
import { gearLayoutFor, gearRestHeight } from "./GearGeometry";
import { airframeFor, type AirframeModel } from "./AeroModel";
import {
  accumulateAerodynamics,
  FixedStepClock,
  integrateStep,
  type StepForces
} from "./FlightIntegrator";
import { availableThrust, type ControlDeflection } from "./Aerodynamics";
import { FlyByWire, type ControlLawMode, type ControlTelemetry } from "./FlyByWire";
import { createSuspensionResult, createWheelStates, solveSuspension } from "./GearSuspension";
import { headingToRenderYaw, WGS84_A } from "../world/GeoCoordinates";
import { standardAeroEnvironment, type AeroEnvironmentSample } from "./AeroEnvironmentSample";
import type { AerodynamicSurrogate } from "./AerodynamicSurrogate";

/**
 * Body axes used throughout this model.
 *
 * ```
 *   forward = +Z    up = +Y    right = −X
 * ```
 *
 * The meshes are authored nose-down-+Z, so forward is +Z and no model
 * correction is needed. Right is **−X**, which is the deliberate part: a body
 * frame with right at +X satisfies `right × up = forward`, and physically
 * `right × up` points *backwards* — so that frame is left-handed and the
 * aircraft renders as a mirror image of itself.
 *
 * It used to be +X, and it cancelled against an equally mirrored world frame,
 * which is why the flight model was geographically correct throughout. See
 * `enuToRenderLocal` for what did not cancel, and `renderFrameHandedness.test`
 * for the invariants both frames now hold.
 *
 * A left-right symmetric airframe is unchanged visually by this, but anything
 * that names a side — the ailerons, the main gear, differential braking — now
 * has its right-hand item at −X.
 */
export const BODY_FORWARD = new THREE.Vector3(0, 0, 1);
export const BODY_UP = new THREE.Vector3(0, 1, 0);
export const BODY_RIGHT = new THREE.Vector3(-1, 0, 0);

/** Earth Gravitational Parameter GM (m^3/s^2) */
const EARTH_GM = 3.986004418e14;

/** Afterburner spool rates, in units of 0..1 per second. */
/**
 * Time constant of the structural load filter, seconds.
 *
 * Long enough that the snatch at the start of an unprotected pull does not
 * count, short enough that a genuinely sustained over-g does.
 */
const STRUCTURAL_FILTER_SECONDS = 0.3;
/**
 * How fast permanent deformation accrues between limit and ultimate load.
 *
 * Slow, because that band is an inspection item rather than a loss. Real
 * aircraft land after 11–12 g excursions and are written up for an over-g
 * check; they do not come apart.
 */
const DEFORMATION_RATE = 0.15;
/**
 * Most of the airframe's life that sub-ultimate over-g may consume.
 *
 * Short of 1 on purpose, and this is the load-bearing part of the model: no
 * amount of time between limit and ultimate load may *destroy* the aircraft.
 * Bending it is what that band does. Failure requires exceeding ultimate.
 */
const DEFORMATION_CEILING = 0.8;
/**
 * Seconds the structure must survive at exactly ultimate load.
 *
 * The certification requirement, and the natural anchor for what happens past
 * it: 1.5 × limit is specified as a load the airframe withstands for three
 * seconds without failing. Above ultimate the clock runs quadratically faster.
 */
const ULTIMATE_SECONDS = 3;

const AFTERBURNER_SPOOL_UP = 1.1;
const AFTERBURNER_SPOOL_DOWN = 1.8;

export interface FlightInput {
  /** -1 (nose down) .. 1 (nose up) */
  pitch: number;
  /** -1 (left) .. 1 (right) */
  roll: number;
  /** -1 (left) .. 1 (right) pure rudder pedal. Never a turn command. */
  yaw: number;
  /**
   * -1 (turn left) .. 1 (turn right) fighter-steering intent.
   *
   * Optional so existing callers — the Zen autopilot, the flight-school
   * demonstrator, tests — keep compiling and simply do not steer this way.
   */
  turn?: number;
  /** -1 (close) .. 1 (open) continuous throttle axis. */
  throttle: number;
  /** -1..1 pitch trim: the flight-path angle the autopilot holds. */
  pitchTrim: number;
  /** Wheel brakes on the ground; the speed brake and Break modifier in the air. */
  brake: boolean;
  /** Afterburner, held. */
  afterburner: boolean;
  /**
   * Direct law: relaxes the fly-by-wire envelope so the aircraft can be flown
   * past its normal alpha limit. This is what makes a Cobra possible.
   */
  directLaw: boolean;
}

export interface FlightConfig {
  /**
   * Which control law owns the stick.
   *
   * All three run the same 6DOF model; see `FlyByWire` for what changes.
   */
  law: ControlLawMode;
  /**
   * Keep the aircraft inside the bank envelope: refuse to roll past the hard
   * limit, and ease a steeper bank back to the hold band hands-off.
   */
  envelopeProtection: boolean;
  infiniteFuel: boolean;
  /** When false, a bad arrival bounces instead of destroying the aircraft. */
  crashesEnabled: boolean;
  /** Route director owns vertical speed; disables the manual neutral-stick damper. */
  routeAutopilot?: boolean;
}

export interface FlightState {
  position: THREE.Vector3;
  orientation: THREE.Quaternion;
  /** World-space velocity, m/s. */
  velocity: THREE.Vector3;
  /** Body-frame angular velocity: x = pitch rate, y = yaw rate, z = roll rate. */
  angularVelocity: THREE.Vector3;
  /**
   * Where the engine actually is, 0..1 — the *effective* throttle.
   *
   * This is what makes thrust, burns fuel and drives the exhaust. It is the
   * lower of the pilot's lever and whatever ceiling the energy manager is
   * currently imposing, so it can fall while B is held and come back on its own
   * when B is released.
   */
  throttle: number;
  /**
   * Where the pilot left the lever, 0..1.
   *
   * Moved only by W/S (and the burner's own full-power request). Nothing else
   * in the aircraft may write it — that separation is the whole point. The
   * Tactical Break's energy manager limits the *engine*; it does not reach into
   * the cockpit and pull the throttle back, so releasing B returns the power the
   * pilot selected without them having to touch a key.
   */
  pilotThrottle: number;
  boost: boolean;
  gearDown: boolean;
  landed: boolean;
  fuel: number;

  // ── Derived, read-only outputs for HUD / effects ────────────────────────────
  /** Angle of attack, radians. */
  alpha: number;
  /** Sideslip angle, radians. */
  beta: number;
  /** Airspeed, m/s. */
  airspeed: number;
  /** Load factor in G. */
  gForce: number;
  /** True while the wing is past its stall angle. */
  stalled: boolean;
  /**
   * 0..1 accumulated structural damage from exceeding the limit load.
   *
   * Zero below the airframe's design limit, rising while it is exceeded, and
   * never recovering — bent metal stays bent. At 1 the aircraft has failed.
   */
  overstress: number;
  /** Vertical speed, m/s. */
  verticalSpeed: number;
  /** True while the envelope limiter is being overridden. */
  directLaw: boolean;
  /** Which control law actually flew the last frame, including a Shift override. */
  controlLaw: ControlLawMode;
  /** 0..1 afterburner spool state. Drives thrust, fuel burn and the flame. */
  afterburnerLevel: number;
  /**
   * 0..1 where the speed brake actually is, after rate limiting.
   *
   * Not "is B held". The energy manager schedules the boards and the actuator
   * takes time to move them, so this is the number the drag model, the HUD and
   * the visual model all have to read.
   */
  speedBrake: number;

  // ── High-altitude & space flight telemetry ─────────────────────────────────
  /** Mach number relative to local speed of sound. */
  mach: number;
  /** Dynamic pressure in Pascals. */
  dynamicPressure: number;
  /** 0..1 intensity of re-entry plasma heating glow. */
  reentryGlow: number;
  /** True while RCS reaction thrusters are active. */
  rcsActive: boolean;
  /** Atmospheric layer classification label. */
  atmosphericRegime: string;

  // ── Ground / crash state ───────────────────────────────────────────────────
  /** True once the aircraft has been wrecked. Cleared only by a respawn. */
  crashed: boolean;
  /** 0..1 severity of the crash, for the explosion and camera shake. */
  crashSeverity: number;
  /** Descent rate at the last ground contact, m/s. */
  impactSpeed: number;
  /** 0 (arrival) .. 1 (greaser) quality of the last successful landing. */
  lastLandingScore: number;
  /** Whether the last touchdown happened on a paved runway. */
  lastTouchdownOnRunway: boolean;
  /** Seconds remaining for the HUD to display the last touchdown grade. */
  landingReportTimer: number;
}

export function createFlightState(
  spec: AircraftSpec,
  position: THREE.Vector3,
  heading: number
): FlightState {
  return {
    position: position.clone(),
    // `heading` is a compass bearing; the render frame's yaw runs the other way.
    orientation: new THREE.Quaternion().setFromAxisAngle(BODY_UP, headingToRenderYaw(heading)),
    velocity: new THREE.Vector3(),
    angularVelocity: new THREE.Vector3(),
    throttle: 0,
    pilotThrottle: 0,
    boost: false,
    gearDown: true,
    landed: true,
    fuel: spec.fuel,
    alpha: 0,
    beta: 0,
    airspeed: 0,
    gForce: 1,
    stalled: false,
    overstress: 0,
    verticalSpeed: 0,
    directLaw: false,
    controlLaw: "assisted",
    afterburnerLevel: 0,
    speedBrake: 0,
    mach: 0,
    dynamicPressure: 0,
    reentryGlow: 0,
    rcsActive: false,
    atmosphericRegime: "TROPOSPHERE",
    crashed: false,
    crashSeverity: 0,
    impactSpeed: 0,
    lastLandingScore: 0,
    lastTouchdownOnRunway: false,
    landingReportTimer: 0
  };
}

/**
 * A quaternion-based flight model with a fly-by-wire control law.
 *
 * Two things drive the design:
 *
 *  1. **Quaternion attitude.** The previous model stored Euler pitch clamped to
 *     ±0.78 rad, which made loops and any sustained high-alpha attitude
 *     impossible. Orientation here is a quaternion integrated from body rates,
 *     so the aircraft can point anywhere with no singularities.
 *
 *  2. **Post-stall aerodynamics.** Past the stall angle the wing blends to a
 *     flat-plate model — lift collapses and drag rises enormously. That is
 *     precisely the physics that makes Pugachev's Cobra work: pitch to ~110°
 *     alpha, the huge drag scrubs speed while momentum carries you forward,
 *     then the nose drops back and you fly away.
 */
export class FlightDynamics {
  /** Reusable scratch objects — this runs 60×/second, so no per-frame allocs. */
  private readonly forward = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly airVelocity = new THREE.Vector3();
  private readonly bodyAir = new THREE.Vector3();
  private readonly forces = new THREE.Vector3();
  private readonly inverseOrientation = new THREE.Quaternion();
  /** Reused by the gear contact solve, which runs every grounded frame. */
  private readonly gearScratch = new THREE.Vector3();
  /** Holds the parked attitude while the virtual parking chocks are engaged. */
  private readonly parkedOrientation = new THREE.Quaternion();
  /** Exact pilot-selected attitude held while rolling with neutral controls. */
  private readonly groundAttitude = new THREE.Quaternion();
  /** Origin and direction of the current pilot-selected ground track. */
  private readonly groundTrackOrigin = new THREE.Vector3();
  private readonly groundTrackDirection = new THREE.Vector3();
  private groundTrackLocked = false;
  private readonly rcs = new RcsController();
  /** Runway/taxi heading held by normal law while the pilot centres the pedals. */
  private groundHeadingReference: number | null = null;
  /**
   * 0..1 automatic rotation blended in as the runway runs out.
   *
   * Zero everywhere except the last few hundred metres of pavement above
   * rotation speed, so a pilot who wants to hold the nose down for a fast
   * low-level departure can, right up until holding it down stops being a
   * decision and becomes an accident.
   */
  private runwayRotation = 0;
  /**
   * Load factor as the *structure* experiences it, g.
   *
   * A short filter on the instantaneous value, and the distinction matters
   * enormously. An unprotected pull snatches to 20 g and back inside a third of
   * a second — partly the airframe genuinely overshooting, partly integration
   * transient — while the load actually *sustained* is nowhere near that.
   * Metal fails from load held over time, not from a number touched on one
   * frame, and reading the raw peak destroyed the aircraft on manoeuvres a
   * pilot would walk away from.
   */
  private structuralLoad = 1;
  /** False until the pilot's throttle lever has been seated from the state. */
  private throttleLeverSeated = false;

  private readonly clock = new FixedStepClock();
  private readonly fbw = new FlyByWire();
  private readonly wheels = createWheelStates();
  private readonly suspension = createSuspensionResult();
  private aerodynamicSurrogate: AerodynamicSurrogate | null = null;
  private readonly stepForces: StepForces = {
    force: new THREE.Vector3(),
    torque: new THREE.Vector3()
  };
  private readonly controls: ControlDeflection = {
    elevator: 0,
    aileron: 0,
    rudder: 0,
    airbrake: 0,
    flaps: 0,
    gearDown: true
  };
  private readonly aeroScratch = {
    lift: new THREE.Vector3(),
    drag: new THREE.Vector3(),
    side: new THREE.Vector3()
  };

  /** Clear controller, clock and strut memory after a spawn or aircraft swap. */
  reset(): void {
    this.clock.reset();
    this.fbw.reset();
    this.groundHeadingReference = null;
    this.runwayRotation = 0;
    this.structuralLoad = 1;
    this.throttleLeverSeated = false;
    this.groundTrackLocked = false;
    for (const wheel of this.wheels) {
      wheel.compression = 0;
      wheel.contact = false;
    }
    this.suspension.anyContact = false;
    this.suspension.impactSpeed = 0;
  }

  setAerodynamicSurrogate(surrogate: AerodynamicSurrogate | null): void {
    this.aerodynamicSurrogate = surrogate;
  }

  /**
   * Advance the aircraft.
   *
   * The frame delta is split into fixed 240 Hz steps and each one integrates
   * real forces and torques. Nothing here commands a rate directly: the stick
   * moves control surfaces, the surfaces make moments, the moments accelerate
   * the airframe against its inertia, and the aerodynamics damp it back. That
   * chain is what the previous rate-driven model skipped, and skipping it is
   * why the aeroplane could not be trimmed, rolled when it should not have, and
   * behaved differently at every frame rate.
   */
  update(
    state: FlightState,
    spec: AircraftSpec,
    input: FlightInput,
    config: FlightConfig,
    wind: THREE.Vector3,
    groundHeight: number,
    dt: number,
    geodeticAltitudeMSL?: number,
    environment?: AeroEnvironmentSample
  ): void {
    // Sanitise before anything can reach the integrator. One non-finite value
    // propagates irreversibly: infinite wind gives NaN alpha, NaN forces and
    // finally a NaN position that corrupts terrain streaming for good.
    if (!Number.isFinite(wind.lengthSq())) wind.set(0, 0, 0);
    if (!Number.isFinite(state.velocity.lengthSq())) state.velocity.set(0, 0, 0);
    if (!Number.isFinite(state.angularVelocity.lengthSq())) state.angularVelocity.set(0, 0, 0);
    if (!Number.isFinite(state.position.lengthSq())) {
      state.position.set(0, Math.max(500, groundHeight + 500), 0);
      state.velocity.set(0, 0, 0);
    }

    const airframe = airframeFor(spec);
    this.updateThrottle(state, spec, input, config, dt);
    this.updateRunwayRotation(state, airframe, dt);
    state.landingReportTimer = Math.max(0, state.landingReportTimer - dt);

    // A spawned aircraft is parked, not abandoned with its brakes released.
    // At idle a strong crosswind still produces real aerodynamic side-force
    // and weathercock moment; without chocks the jet slowly starts rolling and
    // yawing, then the growing slip can drive it into a runaway ground loop even
    // though the player has touched nothing. Hold only a nearly stationary,
    // gear-down aircraft at idle. The first throttle-up frame releases it, and
    // a landing rollout is never captured while it is still moving.
    const groundSpeedSq = state.velocity.x * state.velocity.x + state.velocity.z * state.velocity.z;
    const parkingChocks =
      state.landed &&
      state.gearDown &&
      state.throttle <= 0.02 &&
      input.throttle <= 0 &&
      groundSpeedSq < 1.5 * 1.5;
    const parkedX = state.position.x;
    const parkedZ = state.position.z;
    if (parkingChocks) this.parkedOrientation.copy(state.orientation);

    // On the takeoff roll, neutral attitude controls mean "hold this exact
    // runway track". Aerodynamic crosswind, suspension tolerances and tiny
    // numerical torque imbalances must not steer or rotate the aircraft on the
    // player's behalf. Any explicit pitch/roll/yaw/trim command immediately
    // releases the lock so rotation and ground steering remain pilot-driven.
    const attitudeCommanded =
      Math.abs(input.pitch) > 0.025 ||
      Math.abs(input.roll) > 0.025 ||
      Math.abs(input.yaw) > 0.025 ||
      // A/D is nosewheel steering on the ground, so it counts as a command.
      // Without this the track lock pins position and attitude to the captured
      // centreline and the aircraft simply refuses to turn while taxiing.
      Math.abs(input.turn ?? 0) > 0.025 ||
      Math.abs(input.pitchTrim) > 0.025 ||
      this.runwayRotation > 0.02;
    if (!state.landed || attitudeCommanded) {
      this.groundTrackLocked = false;
    } else if (!this.groundTrackLocked) {
      this.groundTrackLocked = true;
      this.groundAttitude.copy(state.orientation);
      this.groundTrackOrigin.copy(state.position);
      this.groundTrackDirection.copy(BODY_FORWARD).applyQuaternion(state.orientation);
      this.groundTrackDirection.y = 0;
      if (this.groundTrackDirection.lengthSq() < 1e-8) this.groundTrackDirection.set(0, 0, 1);
      else this.groundTrackDirection.normalize();
    }

    this.forward.copy(BODY_FORWARD).applyQuaternion(state.orientation);
    const groundHeading = Math.atan2(this.forward.x, this.forward.z);
    if (!state.landed) {
      this.groundHeadingReference = null;
    } else if (
      this.groundHeadingReference === null ||
      Math.abs(input.yaw) > 0.05 ||
      Math.abs(input.turn ?? 0) > 0.05
    ) {
      // Capture the runway heading at spawn. If the pilot deliberately steers,
      // move the reference with them so releasing the pedals holds the newly
      // selected taxi direction rather than returning to the original runway.
      this.groundHeadingReference = groundHeading;
    }

    // Resolve a deeply embedded spawn once, before the springs see it. The
    // undercarriage remains fully force-driven in normal operation; this guard
    // only handles imported/legacy spawn points below maximum oleo travel, which
    // would otherwise release several times the aircraft's weight like a catapult.
    if (state.landed && state.gearDown && state.velocity.lengthSq() < 25) {
      const layout = gearLayoutFor(airframe);
      const restHeight = gearRestHeight(layout, state.orientation, this.gearScratch);
      const travel = layout.legLength * 0.35;
      const minimum = groundHeight + restHeight - travel * 0.8;
      if (state.position.y < minimum) {
        state.position.y = groundHeight + restHeight - travel / 3;
        state.velocity.y = Math.max(0, state.velocity.y);
      }
    }

    this.controls.gearDown = state.gearDown;
    // The speed brake is scheduled by the energy manager inside the control law
    // and moved at a finite rate; see `FlyByWire`. It is no longer a boolean the
    // key sets directly, because "B is down" and "the boards are out" are not
    // the same statement once the aircraft is managing its own energy.
    // Flaps come out with the gear below a speed the wing actually needs them.
    // Take-off/approach flap, not full landing flap. Full flap at neutral alpha
    // generated enough lift to launch the aircraft hands-off before rotation and
    // made wheel brakes disappear because the tyres were no longer on the road.
    this.controls.flaps = state.gearDown && state.airspeed < airframe.stallSpeed * 1.9 ? 0.32 : 0;

    const steps = this.clock.consume(dt);
    const h = this.clock.step;
    for (let step = 0; step < steps; step += 1) {
      this.substep(
        state,
        spec,
        airframe,
        input,
        config,
        wind,
        groundHeight,
        h,
        geodeticAltitudeMSL,
        environment
      );
    }

    if (this.groundTrackLocked && state.landed) {
      // Project the rollout onto the captured runway line. Vertical suspension
      // remains physical, but there is exactly zero uncommanded lateral drift,
      // yaw, pitch or roll while the player's attitude controls are centred.
      const alongTrack =
        (state.position.x - this.groundTrackOrigin.x) * this.groundTrackDirection.x +
        (state.position.z - this.groundTrackOrigin.z) * this.groundTrackDirection.z;
      state.position.x = this.groundTrackOrigin.x + this.groundTrackDirection.x * alongTrack;
      state.position.z = this.groundTrackOrigin.z + this.groundTrackDirection.z * alongTrack;
      const forwardSpeed =
        state.velocity.x * this.groundTrackDirection.x +
        state.velocity.z * this.groundTrackDirection.z;
      state.velocity.x = this.groundTrackDirection.x * forwardSpeed;
      state.velocity.z = this.groundTrackDirection.z * forwardSpeed;
      state.angularVelocity.set(0, 0, 0);
      state.orientation.copy(this.groundAttitude);
    }

    // ── The undercarriage holds the wings level ──────────────────────────────
    // A tricycle gear on the ground cannot roll: three wheels on a surface
    // define a plane, and the aircraft sits in it. Steering therefore has to
    // look like a car turning on its nosewheel — heading changes, attitude does
    // not — and A/D banking the aeroplane while it taxis is simply wrong.
    //
    // It became reachable when A/D was given to the nosewheel: the ground-track
    // lock above pins attitude outright, and a steering command has to release
    // that lock in order to go anywhere, which also released the roll axis to
    // whatever the rudder's aerodynamic side-force was doing.
    //
    // So roll is levelled directly while the wheels are carrying the aircraft.
    // Heading comes from the physics and is untouched; only bank is removed, and
    // only while the pilot is not commanding an attitude. Rotation for takeoff,
    // the landing flare and a wing-low crosswind touchdown all still own the
    // aircraft, because each of them commands pitch or roll.
    const wheelsCarrying =
      state.landed &&
      state.gearDown &&
      !state.crashed &&
      Math.abs(input.roll) <= 0.025 &&
      Math.abs(input.pitch) <= 0.05 &&
      this.runwayRotation <= 0.02;
    if (wheelsCarrying && !this.groundTrackLocked) {
      this.forward.copy(BODY_FORWARD).applyQuaternion(state.orientation);
      const heading = Math.atan2(this.forward.x, this.forward.z);
      // Rebuilt as a pure yaw: wings level, nose on the horizon, pointing
      // wherever the nosewheel has taken it.
      state.orientation.setFromAxisAngle(BODY_UP, heading);
      // And the rates that would take it out of that plane again.
      state.angularVelocity.x = 0;
      state.angularVelocity.z = 0;
    }

    if (parkingChocks) {
      // Keep vertical suspension travel so the oleos can settle under weight;
      // chock only motion along the pavement and attitude drift.
      state.position.x = parkedX;
      state.position.z = parkedZ;
      state.velocity.x = 0;
      state.velocity.z = 0;
      state.angularVelocity.set(0, 0, 0);
      state.orientation.copy(this.parkedOrientation);
    }

    // ── Ground hold ──────────────────────────────────────────────────────────
    // The takeoff belongs to the pilot: until the stick is pulled (or the
    // runway-end assist arms), the wheels stay on the pavement no matter how
    // much lift the wing is making, so the aircraft accelerates down the runway
    // instead of floating off on its own at rotation speed. This only clamps the
    // aircraft from rising *above* full gear extension — all the suspension
    // travel below that is untouched, so a rolling jet still rides the oleos.
    const rotationIntent = input.pitch > 0.05 || this.runwayRotation > 0.02;
    if (state.landed && state.gearDown && !state.crashed && !rotationIntent) {
      const layout = gearLayoutFor(airframe);
      const restY = groundHeight + gearRestHeight(layout, state.orientation, this.gearScratch);
      if (state.position.y > restY) {
        state.position.y = restY;
        if (state.velocity.y > 0) state.velocity.y = 0;
      }
    }

    state.verticalSpeed = state.velocity.y;
    state.speedBrake = this.controls.airbrake;
    state.directLaw = input.directLaw || config.law === "direct";
    state.controlLaw = state.directLaw ? "direct" : config.law;
    this.updateGroundState(state, spec, airframe, config, groundHeight);
  }

  /** Live control-law state, for the HUD and the development telemetry panel. */
  get telemetry(): Readonly<ControlTelemetry> {
    return this.fbw.telemetry;
  }

  /** One fixed physics step. */
  private substep(
    state: FlightState,
    spec: AircraftSpec,
    airframe: AirframeModel,
    input: FlightInput,
    config: FlightConfig,
    wind: THREE.Vector3,
    groundHeight: number,
    h: number,
    geodeticAltitudeMSL?: number,
    environment?: AeroEnvironmentSample
  ): void {
    const altitudeMSL = geodeticAltitudeMSL ?? state.position.y;
    const atmos = getAtmosphericState(altitudeMSL);
    const aeroEnvironment = environment ?? standardAeroEnvironment(atmos, wind);

    this.forward.copy(BODY_FORWARD).applyQuaternion(state.orientation);
    this.up.copy(BODY_UP).applyQuaternion(state.orientation);
    this.right.copy(BODY_RIGHT).applyQuaternion(state.orientation);

    this.airVelocity.copy(state.velocity).sub(wind);
    const airspeed = this.airVelocity.length();
    state.airspeed = airspeed;
    state.mach = airspeed / Math.max(1, aeroEnvironment.speedOfSoundMetersPerSecond);
    state.atmosphericRegime = atmos.regime;

    this.inverseOrientation.copy(state.orientation).invert();
    this.bodyAir.copy(this.airVelocity).applyQuaternion(this.inverseOrientation);

    // Geocentric inverse-square gravity.
    const rEarth = WGS84_A + Math.max(0, altitudeMSL);
    const gravityAccel = EARTH_GM / (rEarth * rEarth);
    const weight = airframe.mass * gravityAccel;

    // Bank angle, positive right-wing-down: the right wing dipping puts a
    // negative y on the body's right axis.
    const bank = Math.atan2(-this.right.y, this.up.y);

    this.stepForces.force.set(0, 0, 0);
    this.stepForces.torque.set(0, 0, 0);

    // ── Fly-by-wire → control surfaces ──────────────────────────────────────
    this.fbw.compute(
      // `autoLevel` is a config option rather than an input, so it is merged in
      // here instead of widening FlightInput for one flag.
      {
        pitch: state.landed ? Math.max(input.pitch, this.runwayRotation * 0.9) : input.pitch,
        pitchTrim: input.pitchTrim,
        roll: input.roll,
        yaw: input.yaw,
        // Shift is a momentary Direct-law override on top of whichever law the
        // player selected, so it works from Assisted and Realistic alike. It is
        // passed as a *held demand* rather than by swapping the law, so the
        // controller can crossfade between the two instead of switching.
        law: config.law,
        directDemand: input.directLaw,
        // A/D fighter steering and the B speed brake / Tactical Break modifier.
        // Both are demands the control law interprets; neither reaches the
        // integrator except through the surfaces the law ends up moving.
        turn: input.turn ?? 0,
        breakDemand: input.brake,
        envelopeProtection: config.envelopeProtection
      },
      {
        alpha: state.alpha,
        // Converted into the pilot's sense; see FlyByWireSense.
        pitchRate: -state.angularVelocity.x,
        rollRate: state.angularVelocity.z,
        yawRate: -state.angularVelocity.y,
        loadFactor: state.gForce,
        beta: state.beta,
        bank,
        pitchAttitude: Math.asin(THREE.MathUtils.clamp(this.forward.y, -1, 1)),
        airspeed,
        mach: state.mach,
        // Last step's dynamic pressure: the turn director and energy manager
        // need q̄ to state their answers in g, and it is measured a few
        // milliseconds before the aero pass recomputes it.
        dynamicPressure: state.dynamicPressure,
        verticalSpeed: state.velocity.y,
        altitudeAGL: state.position.y - groundHeight,
        onGround: state.landed,
        gearDown: state.gearDown,
        groundHeadingError:
          this.groundHeadingReference === null
            ? 0
            : Math.atan2(
                Math.sin(this.groundHeadingReference - Math.atan2(this.forward.x, this.forward.z)),
                Math.cos(this.groundHeadingReference - Math.atan2(this.forward.x, this.forward.z))
              )
      },
      airframe,
      this.controls,
      h
    );

    // ── Aerodynamics ────────────────────────────────────────────────────────
    const flow = accumulateAerodynamics(
      this.bodyAir,
      state.orientation,
      state.angularVelocity,
      airspeed,
      aeroEnvironment.densityKilogramsPerCubicMeter,
      state.mach,
      airframe,
      this.controls,
      this.stepForces,
      this.aeroScratch
    );
    state.alpha = flow.alpha;
    state.beta = flow.beta;
    state.stalled = flow.stalled;
    state.dynamicPressure = flow.dynamicPressure;

    // Ground effect: close to the surface the wing is measurably more
    // efficient, which is what makes a heavy aeroplane float in the flare.
    //
    // This scales the lift the wing is *already* making rather than adding a
    // fraction of the aircraft's weight. The additive form handed a stationary
    // aeroplane free lift out of nothing, which only stayed hidden while the
    // undercarriage was six times too tall and the fuselage therefore sat most
    // of a wingspan off the ground. With the gear at its real height the
    // aircraft is permanently deep in ground effect, and a parked jet was being
    // given a sixth of its weight in lift — enough to unload the wheels and rob
    // the brakes of the load they need to bite.
    const height = state.position.y - groundHeight;
    const groundEffectBand = airframe.span * 0.5;
    if (height >= 0 && height < groundEffectBand) {
      const proximity = 1 - height / groundEffectBand;
      this.stepForces.force.addScaledVector(this.up, flow.lift * 0.16 * proximity * proximity);
    }

    // ── Thrust ──────────────────────────────────────────────────────────────
    const thrust = availableThrust(
      airframe,
      state.throttle,
      state.afterburnerLevel,
      aeroEnvironment.densityKilogramsPerCubicMeter / 1.225,
      state.mach
    );
    this.stepForces.force.addScaledVector(this.forward, thrust);
    if (airframe.thrustVectorDegrees > 0) {
      // The F119 nozzles vector ±20° in pitch and are integrated into the
      // flight-control system.
      //
      // Driven by the nozzle's own effector position, not by the elevator. That
      // distinction is the whole point of the allocator: previously the nozzles
      // simply mirrored the tails, so thrust vectoring added a fixed fraction of
      // pitch power everywhere and contributed *least* where it matters most. Now
      // the allocator hands the nozzles a rising share of the pitch axis as
      // dynamic pressure collapses and the tails stall out, and the nozzle moves
      // at its own — comparatively slow — actuator rate to get there.
      //
      // Authority still follows real thrust, so it fades with throttle and
      // altitude exactly as an engine-derived moment should.
      const vectorAngle =
        THREE.MathUtils.degToRad(airframe.thrustVectorDegrees) * this.fbw.effectorState.nozzlePitch;
      this.stepForces.torque.x -= thrust * airframe.chord * Math.sin(vectorAngle) * 0.78;
    }

    // A vortex encounter is environmental authority, not a visual effect. The
    // induced vertical velocity already enters air-relative flow through the
    // sampled wind vector; this bounded moment supplies the asymmetric part of
    // the pair, which a uniform centre-point flow sample cannot represent.
    const wakeStrength = THREE.MathUtils.clamp(aeroEnvironment.wakeStrength ?? 0, 0, 1);
    const wakeRollRate = aeroEnvironment.wakeRollRateRadiansPerSecond ?? 0;
    if (wakeStrength > 0 && Number.isFinite(wakeRollRate)) {
      const rollAcceleration = THREE.MathUtils.clamp(
        (wakeRollRate - state.angularVelocity.z) * (1.2 + wakeStrength * 2.8),
        -2.5,
        2.5
      );
      this.stepForces.torque.z += rollAcceleration * airframe.inertia.z;
    }

    // ── Gravity ─────────────────────────────────────────────────────────────
    this.stepForces.force.y -= weight;

    // ── Undercarriage ───────────────────────────────────────────────────────
    // Only solved when a wheel could plausibly reach: the strut springs are
    // stiff, and running them at altitude is wasted work.
    if (state.gearDown && height < airframe.span) {
      // Nose-wheel authority fades with speed rather than vanishing at a
      // threshold: full deflection while taxiing, a few degrees by rotation
      // speed where the rudder has taken over. The old hard cut at 40 m/s
      // stepped the steering angle to zero part-way down the takeoff roll and
      // snatched the nose straight.
      const steerFade = THREE.MathUtils.clamp(1 - (airspeed - 12) / 48, 0.08, 1);
      solveSuspension(
        {
          position: state.position,
          orientation: state.orientation,
          velocity: state.velocity,
          angularVelocity: state.angularVelocity,
          groundHeight,
          mass: airframe.mass,
          layout: gearLayoutFor(airframe),
          brake: input.brake ? 1 : 0,
          // Holding the wheel brakes and pushing a pedal drags that main and
          // pivots the aircraft, which is how a tight turn on the apron is made.
          brakeDifferential: input.brake ? this.controls.rudder : 0,
          steer: this.controls.rudder * 0.5 * steerFade,
          gearDown: state.gearDown
        },
        this.wheels,
        this.suspension
      );
      this.stepForces.force.add(this.suspension.force);
      this.stepForces.torque.add(this.suspension.torque);
      if (this.suspension.impactSpeed > state.impactSpeed) {
        state.impactSpeed = this.suspension.impactSpeed;
      }
    } else {
      this.suspension.anyContact = false;
    }

    // ── Reaction control, for flight where the air is too thin for surfaces ──
    state.rcsActive =
      !state.landed &&
      this.rcs.applyRCS(state.angularVelocity, input, state.dynamicPressure, h) > 0.05;

    // Load factor is aerodynamic lift over weight. Gravity is deliberately
    // excluded: in steady level flight the *net* force is zero, so including it
    // would read 0 G straight and level instead of the 1 G a pilot feels.
    state.gForce = flow.lift / Math.max(1, weight);

    // ── Over-g ───────────────────────────────────────────────────────────────
    // Direct Law does not get a g protection, and it should not: removing the
    // protections is the entire point of it, and adding one back would make it
    // Realistic with worse damping. What stops the pilot is the *airframe*.
    //
    // The distinction matters because the wing is not the limit here. At 320 m/s
    // and 8 km this aircraft can aerodynamically make about 20 g — `q̄·S·CL_max/W`
    // says so — and under Direct Law it will, because nothing is standing in the
    // way. Structure is what says no, and it says no by breaking, which is a
    // consequence rather than a rule and therefore in keeping with everything
    // else here: nothing is scripted, and the number comes from the airframe.
    //
    // Between limit and ultimate load the aircraft accumulates permanent damage
    // and keeps flying; past ultimate it comes apart. Damage never heals.
    // Filtered, not instantaneous — see `structuralLoad`. Nothing here reads the
    // one-frame peak, because the one-frame peak is not what breaks aeroplanes.
    this.structuralLoad +=
      (Math.abs(state.gForce) - this.structuralLoad) *
      (1 - Math.exp(-h / STRUCTURAL_FILTER_SECONDS));
    // ── Two regimes, because the real structure has two ────────────────────
    // Below limit load the airframe carries the load *indefinitely* — that is
    // what limit load means, and what runs out first is the pilot, not the
    // aeroplane. Between limit and ultimate it deforms permanently but survives:
    // aircraft land after 11–12 g excursions and are written up for an over-g
    // inspection. Only past ultimate is failure on the table, and even there
    // the certification requirement is three seconds of survival.
    const span = Math.max(0.1, airframe.ultimateLoad - airframe.limitLoad);
    if (this.structuralLoad > airframe.limitLoad) {
      const severity = Math.min(1, (this.structuralLoad - airframe.limitLoad) / span);
      state.overstress = Math.min(
        DEFORMATION_CEILING,
        state.overstress + severity * severity * h * DEFORMATION_RATE
      );
    }
    if (this.structuralLoad > airframe.ultimateLoad) {
      // Quadratic past ultimate: three seconds at 13.5 g, about half a second
      // at 20. A transient never gets near either, because the load this reads
      // is filtered — see `structuralLoad`.
      const excess = 1 + (this.structuralLoad - airframe.ultimateLoad) / span;
      state.overstress = Math.min(1, state.overstress + (excess * excess * h) / ULTIMATE_SECONDS);
    }
    if (state.overstress >= 1 && !state.crashed && config.crashesEnabled) {
      state.crashed = true;
      state.crashSeverity = 1;
    }

    // ── Integrate ───────────────────────────────────────────────────────────
    integrateStep(state, this.stepForces, airframe.mass, airframe.inertia, h);

    // Orbital speeds are legitimate above the atmosphere; inside it, cap at a
    // generous multiple of the spec's quoted speed so a runaway cannot escape.
    const baseLimit = spec.speed * (1.25 + state.afterburnerLevel * 0.4);
    // Supercruise dry, Mach 2.25 in reheat — the published F-22 envelope. This
    // is a backstop against a runaway, not the thing that sets top speed: with
    // the transonic drag curve corrected the airframe reaches its own
    // equilibrium below this at every altitude, so the limiter should sit
    // above the real aircraft's number rather than quietly becoming it.
    const f22Limit =
      aeroEnvironment.speedOfSoundMetersPerSecond *
      THREE.MathUtils.lerp(1.6, 2.25, state.afterburnerLevel);
    const atmosphericLimit = spec.id === "f-22-raptor" ? f22Limit : baseLimit;
    const speedLimit = altitudeMSL > 40_000 ? Math.max(atmosphericLimit, 9_000) : atmosphericLimit;
    if (!Number.isFinite(state.velocity.lengthSq())) state.velocity.set(0, 0, 0);
    else if (state.velocity.length() > speedLimit) state.velocity.setLength(speedLimit);

    // Re-entry heating, for the plasma glow.
    const heating = state.dynamicPressure * Math.pow(airspeed, 2.2);
    state.reentryGlow = THREE.MathUtils.clamp((heating - 5e6) / 2e8, 0, 1);
  }

  /**
   * Decide whether the aircraft is rolling, flying, or wrecked.
   *
   * Contact itself is already handled by the struts — this only classifies the
   * result. `landed` is now simply "a wheel is carrying load", so it becomes
   * true on touchdown and false again the moment the aircraft flies off the
   * end of its own rotation, with no teleporting and no attitude snapping.
   */
  private updateGroundState(
    state: FlightState,
    spec: AircraftSpec,
    airframe: AirframeModel,
    config: FlightConfig,
    groundHeight: number
  ): void {
    const contact = this.suspension.anyContact;
    const layout = gearLayoutFor(airframe);

    if (state.crashed) {
      // Wreckage settles and stays put.
      state.velocity.multiplyScalar(0.94);
      state.angularVelocity.multiplyScalar(0.9);
      const floor = groundHeight + layout.contactDrop * 0.5;
      if (state.position.y < floor) state.position.y = floor;
      return;
    }

    // A belly arrival, a wing strike or flying into terrain: the fuselage is
    // below where the wheels would be, or the aircraft is not upright.
    const fuselageClearance = state.position.y - groundHeight;
    const upright = this.up.y > 0.35;
    const struck = fuselageClearance < layout.contactDrop * 0.35;

    if (struck && (!upright || !state.gearDown || state.impactSpeed > 12)) {
      if (!config.crashesEnabled) {
        state.position.y = groundHeight + layout.contactDrop;
        state.velocity.y = Math.abs(state.velocity.y) * 0.3 + 4;
        state.angularVelocity.multiplyScalar(0.3);
        state.impactSpeed = 0;
        return;
      }
      const speedFactor = THREE.MathUtils.clamp(state.velocity.length() / spec.speed, 0, 1);
      state.crashed = true;
      state.crashSeverity = THREE.MathUtils.clamp(0.35 + speedFactor + (upright ? 0 : 0.3), 0, 1);
      return;
    }

    if (contact && !state.landed) {
      // Touchdown. Grade it on how gently the struts were loaded.
      state.landed = true;
      state.lastTouchdownOnRunway = Boolean(
        findRunway(state.position.x, state.position.z)?.onRunway
      );
      state.lastLandingScore = THREE.MathUtils.clamp(1 - state.impactSpeed / 9, 0, 1);
      state.landingReportTimer = 5;
    } else if (!contact && state.landed) {
      // A spring strut naturally unloads for individual integration steps. Do
      // not call that flight: require the entire gear to be clear of the surface
      // and the aircraft to be genuinely flying. This removes the ground/air
      // flicker that produced repeated phantom landings while parked in gusty
      // weather.
      //
      // The old speed gate used the arcade `spec.takeoffSpeed` (212 kt for the
      // Raptor), which the over-rotation left it never reaching — so a jet a
      // kilometre in the air was still flagged "landed". Rotation speed comes
      // from the physically derived stall speed instead, and a solid climb above
      // full gear extension is on its own enough to call it airborne.
      const restHeight = gearRestHeight(layout, state.orientation, this.gearScratch);
      const clearOfGear = state.position.y - groundHeight > restHeight + layout.contactDrop * 0.1;
      // Both a genuine climb *and* flying speed: a fast landing rollout (no climb)
      // must never register as flight, or every touchdown flickers back airborne.
      const flyingAway = state.velocity.y > 0.5 && state.airspeed > airframe.stallSpeed * 0.9;
      if (clearOfGear && flyingAway) state.landed = false;
    }
    if (!contact) state.impactSpeed = 0;
  }

  /**
   * The runway-end takeoff assist.
   *
   * Zero everywhere except the last stretch of pavement above a speed the wing
   * can rotate at, so a pilot who wants to hold the nose down for a fast
   * low-level departure can — right up until holding it down stops being a
   * decision and becomes running off the end. Then this ramps in and rotates the
   * aircraft on its own (it feeds `pitch = max(input.pitch, runwayRotation·0.9)`
   * into the fly-by-wire, which the ground attitude cap turns into a clean
   * rotation rather than a launch).
   */
  private updateRunwayRotation(state: FlightState, airframe: AirframeModel, dt: number): void {
    let target = 0;
    // Only ever a *takeoff* assist: it arms at high power on the roll, so a
    // landing rollout (idle/braking) past the same point is never flown back off.
    const rotateCapable = state.airspeed > airframe.stallSpeed * 1.02 && state.throttle > 0.5;
    if (state.landed && state.gearDown && !state.crashed && rotateCapable) {
      const fix = findRunway(state.position.x, state.position.z);
      if (fix?.onRunway) {
        // Which end of the runway are we rolling toward?
        const yaw = headingToRenderYaw(fix.heading);
        const axisX = Math.sin(yaw);
        const axisZ = Math.cos(yaw);
        const alongVelocity = state.velocity.x * axisX + state.velocity.z * axisZ;
        const remaining = alongVelocity >= 0 ? fix.runwayLength - fix.alongRunway : fix.alongRunway;
        // Arm over the last 650 m → 250 m of pavement.
        target = 1 - THREE.MathUtils.clamp(THREE.MathUtils.smoothstep(remaining, 250, 650), 0, 1);
      }
    }
    // Commit fairly briskly once armed; release quickly the instant it is airborne.
    const rate = target > this.runwayRotation ? 1.4 : 3;
    this.runwayRotation += (target - this.runwayRotation) * (1 - Math.exp(-rate * dt));
    if (this.runwayRotation < 0.02) this.runwayRotation = 0;
  }

  private updateThrottle(
    state: FlightState,
    spec: AircraftSpec,
    input: FlightInput,
    config: FlightConfig,
    dt: number
  ): void {
    // ── The lever belongs to the pilot ───────────────────────────────────────
    // W/S move this and nothing else does. A state constructed elsewhere — a
    // spawn, a saved flight, a test — may set only `throttle`, so the lever is
    // seated from the engine exactly *once* per controller, on the first step
    // after a reset. Doing it continuously instead makes the lever ratchet: the
    // engine lags the lever by design, so "the lever may not sit below the
    // engine" quietly means "the lever may not be closed faster than the engine
    // spools down", and the throttle can never be brought back to idle at all.
    if (!this.throttleLeverSeated) {
      this.throttleLeverSeated = true;
      if (!(state.pilotThrottle >= state.throttle)) state.pilotThrottle = state.throttle;
    }
    state.pilotThrottle = THREE.MathUtils.clamp(
      state.pilotThrottle + input.throttle * 0.5 * dt,
      0,
      1
    );

    // ── The energy manager's throttle ceiling ────────────────────────────────
    // A speed brake is only a speed brake if the engine lets it be one: with
    // reheat lit the boards are worth less thrust than the burner adds, so B
    // deployed fully still *accelerates* the aircraft. Since reheat latches,
    // that leaves a player who lit it once wondering why the brake does nothing
    // at all. Closing the throttle and opening the boards is one decision, so
    // the manager makes it as one. See `TacticalBreak`.
    //
    // A ceiling, never a command. The effective throttle is the *lower* of the
    // lever and the ceiling, which has two consequences that matter: the manager
    // can only ever take power away, and the moment the schedule retracts the
    // boards the ceiling lifts and the engine returns to what the pilot
    // selected — with no further input from them. Previously the ceiling was
    // written back into `state.throttle`, which *was* the lever, so a break
    // silently pulled the throttle back and left it there; the player then had
    // to notice and press W again to get their own setting back.
    const ceiling = THREE.MathUtils.clamp(this.fbw.telemetry.throttleLimit, 0, 1);
    const commanded = Math.min(state.pilotThrottle, ceiling);
    // The engine still has to spool: a step in the command is not a step in the
    // thrust, in either direction.
    state.throttle = THREE.MathUtils.clamp(
      state.throttle + (commanded - state.throttle) * (1 - Math.exp(-3.5 * dt)),
      0,
      1
    );
    if (Math.abs(state.throttle - commanded) < 0.002) state.throttle = commanded;

    // The burner needs the engine near military power and fuel in the tanks.
    // Military power alone is *not* reheat: an F-22 supercruises past Mach 1.4
    // dry at altitude, and cannot pass Mach 1 dry down low. Both are correct,
    // and both are what makes the burner worth having.
    const wantsBurner =
      input.afterburner &&
      !this.fbw.telemetry.suppressAfterburner &&
      state.throttle > 0.55 &&
      state.fuel > 0;
    const spoolRate = wantsBurner ? AFTERBURNER_SPOOL_UP : AFTERBURNER_SPOOL_DOWN;
    state.afterburnerLevel = THREE.MathUtils.clamp(
      state.afterburnerLevel + (wantsBurner ? spoolRate : -spoolRate) * dt,
      0,
      1
    );
    state.boost = state.afterburnerLevel > 0.05;

    if (!config.infiniteFuel) {
      // Reheat is enormously thirsty — roughly three times dry consumption.
      const burn = (0.012 + state.throttle * 0.04 + state.afterburnerLevel * 0.13) * dt;
      state.fuel = THREE.MathUtils.clamp(state.fuel - burn, 0, spec.fuel);
      if (state.fuel <= 0) {
        state.throttle = Math.min(state.throttle, 0.15);
        state.afterburnerLevel = 0;
        state.boost = false;
      }
    }
  }
}
