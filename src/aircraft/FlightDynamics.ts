import * as THREE from "three";
import { findRunway } from "../world/airport/AirportRegistry";
import type { AircraftSpec } from "./AircraftData";
import { getAtmosphericState } from "../world/AtmosphereModel";
import { RcsController } from "./RcsController";
import { GEAR_CONTACT_DROP, gearRestHeight } from "./GearGeometry";
import { buildAirframe, type AirframeModel } from "./AeroModel";
import {
  accumulateAerodynamics,
  FixedStepClock,
  integrateStep,
  type StepForces
} from "./FlightIntegrator";
import { availableThrust, type ControlDeflection } from "./Aerodynamics";
import { FlyByWire } from "./FlyByWire";
import {
  createSuspensionResult,
  createWheelStates,
  solveSuspension
} from "./GearSuspension";
import { WGS84_A } from "../world/GeoCoordinates";

/**
 * Body axes used throughout this model. The aircraft meshes are authored with
 * the nose down +Z, so:
 *   forward = +Z, up = +Y, right = +X
 */
export const BODY_FORWARD = new THREE.Vector3(0, 0, 1);
export const BODY_UP = new THREE.Vector3(0, 1, 0);
export const BODY_RIGHT = new THREE.Vector3(1, 0, 0);

/** Earth Gravitational Parameter GM (m^3/s^2) */
const EARTH_GM = 3.986004418e14;

/** Afterburner spool rates, in units of 0..1 per second. */
const AFTERBURNER_SPOOL_UP = 1.1;
const AFTERBURNER_SPOOL_DOWN = 1.8;

export interface FlightInput {
  /** -1 (nose down) .. 1 (nose up) */
  pitch: number;
  /** -1 (left) .. 1 (right) */
  roll: number;
  /** -1 .. 1 rudder */
  yaw: number;
  /** -1 (close) .. 1 (open) continuous throttle axis. */
  throttle: number;
  /** -1..1 pitch trim: the flight-path angle the autopilot holds. */
  pitchTrim: number;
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
  /** Fly-by-wire holds the aircraft inside a safe envelope. */
  assist: boolean;
  /** Auto-level the wings when the stick is centred. */
  autoLevel: boolean;
  infiniteFuel: boolean;
  /** When false, a bad arrival bounces instead of destroying the aircraft. */
  crashesEnabled: boolean;
}

export interface FlightState {
  position: THREE.Vector3;
  orientation: THREE.Quaternion;
  /** World-space velocity, m/s. */
  velocity: THREE.Vector3;
  /** Body-frame angular velocity: x = pitch rate, y = yaw rate, z = roll rate. */
  angularVelocity: THREE.Vector3;
  throttle: number;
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
  /** Vertical speed, m/s. */
  verticalSpeed: number;
  /** True while the envelope limiter is being overridden. */
  directLaw: boolean;
  /** 0..1 afterburner spool state. Drives thrust, fuel burn and the flame. */
  afterburnerLevel: number;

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

export function createFlightState(spec: AircraftSpec, position: THREE.Vector3, heading: number): FlightState {
  return {
    position: position.clone(),
    orientation: new THREE.Quaternion().setFromAxisAngle(BODY_UP, heading),
    velocity: new THREE.Vector3(),
    angularVelocity: new THREE.Vector3(),
    throttle: 0,
    boost: false,
    gearDown: true,
    landed: true,
    fuel: spec.fuel,
    alpha: 0,
    beta: 0,
    airspeed: 0,
    gForce: 1,
    stalled: false,
    verticalSpeed: 0,
    directLaw: false,
    afterburnerLevel: 0,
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
  /** True while an A/D rudder turn is awaiting a wings-level release. */
  private rudderReleaseRecovery = false;
  private readonly rcs = new RcsController();

  /** Airframes are derived once per spec and reused; the maths is not cheap. */
  private readonly airframes = new Map<string, AirframeModel>();
  private readonly clock = new FixedStepClock();
  private readonly fbw = new FlyByWire();
  private readonly wheels = createWheelStates();
  private readonly suspension = createSuspensionResult();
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
    this.rudderReleaseRecovery = false;
    for (const wheel of this.wheels) {
      wheel.compression = 0;
      wheel.contact = false;
    }
    this.suspension.anyContact = false;
    this.suspension.impactSpeed = 0;
  }

  private airframeFor(spec: AircraftSpec): AirframeModel {
    let airframe = this.airframes.get(spec.id);
    if (!airframe) {
      airframe = buildAirframe(spec);
      this.airframes.set(spec.id, airframe);
    }
    return airframe;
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
    geodeticAltitudeMSL?: number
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

    const airframe = this.airframeFor(spec);
    this.updateThrottle(state, spec, input, config, dt);
    state.landingReportTimer = Math.max(0, state.landingReportTimer - dt);

    // Resolve a deeply embedded spawn once, before the springs see it. The
    // undercarriage remains fully force-driven in normal operation; this guard
    // only handles imported/legacy spawn points below maximum oleo travel, which
    // would otherwise release several times the aircraft's weight like a catapult.
    if (state.landed && state.gearDown && state.velocity.lengthSq() < 25) {
      const restHeight = gearRestHeight(state.orientation, spec.scale, this.gearScratch);
      const travel = 0.42 * spec.scale;
      const minimum = groundHeight + restHeight - travel * 0.8;
      if (state.position.y < minimum) {
        state.position.y = groundHeight + restHeight - travel / 3;
        state.velocity.y = Math.max(0, state.velocity.y);
      }
    }

    if (Math.abs(input.yaw) > 0.05 && Math.abs(input.roll) < 0.05) {
      this.rudderReleaseRecovery = true;
    } else if (Math.abs(input.roll) > 0.05) {
      this.rudderReleaseRecovery = false;
    }

    this.controls.gearDown = state.gearDown;
    this.controls.airbrake = input.brake ? 1 : 0;
    // Flaps come out with the gear below a speed the wing actually needs them.
    // Take-off/approach flap, not full landing flap. Full flap at neutral alpha
    // generated enough lift to launch the aircraft hands-off before rotation and
    // made wheel brakes disappear because the tyres were no longer on the road.
    this.controls.flaps = state.gearDown && state.airspeed < airframe.stallSpeed * 1.9 ? 0.38 : 0;

    const steps = this.clock.consume(dt);
    const h = this.clock.step;
    for (let step = 0; step < steps; step += 1) {
      this.substep(state, spec, airframe, input, config, wind, groundHeight, h, geodeticAltitudeMSL);
    }

    state.verticalSpeed = state.velocity.y;
    state.directLaw = input.directLaw || !config.assist;
    this.updateGroundState(state, spec, config, groundHeight);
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
    geodeticAltitudeMSL?: number
  ): void {
    const altitudeMSL = geodeticAltitudeMSL ?? state.position.y;
    const atmos = getAtmosphericState(altitudeMSL);

    this.forward.copy(BODY_FORWARD).applyQuaternion(state.orientation);
    this.up.copy(BODY_UP).applyQuaternion(state.orientation);
    this.right.copy(BODY_RIGHT).applyQuaternion(state.orientation);

    this.airVelocity.copy(state.velocity).sub(wind);
    const airspeed = this.airVelocity.length();
    state.airspeed = airspeed;
    state.mach = airspeed / Math.max(1, atmos.speedOfSound);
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
    if (
      this.rudderReleaseRecovery &&
      Math.abs(input.yaw) < 0.05 &&
      Math.abs(bank) < THREE.MathUtils.degToRad(2.5) &&
      Math.abs(state.angularVelocity.z) < 0.08
    ) {
      this.rudderReleaseRecovery = false;
    }

    this.stepForces.force.set(0, 0, 0);
    this.stepForces.torque.set(0, 0, 0);

    // ── Fly-by-wire → control surfaces ──────────────────────────────────────
    this.fbw.compute(
      // `autoLevel` is a config option rather than an input, so it is merged in
      // here instead of widening FlightInput for one flag.
      {
        pitch: input.pitch,
        pitchTrim: input.pitchTrim,
        roll: input.roll,
        yaw: input.yaw,
        // Turning Flight Assist off is the persistent manual/direct law. Shift
        // remains a momentary override when the assisted law is enabled.
        directLaw: input.directLaw || !config.assist,
        autoLevel: config.autoLevel && config.assist,
        recoverBank: config.assist && this.rudderReleaseRecovery
      },
      {
        alpha: state.alpha,
        // Converted into the pilot's sense; see FlyByWireSense.
        pitchRate: -state.angularVelocity.x,
        rollRate: -state.angularVelocity.z,
        yawRate: state.angularVelocity.y,
        loadFactor: state.gForce,
        beta: state.beta,
        bank,
        airspeed,
        onGround: state.landed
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
      atmos.density,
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

    // Ground effect: within a wingspan of the surface the wing is measurably
    // more efficient, which is what makes a heavy aeroplane float in the flare.
    const height = state.position.y - groundHeight;
    if (height >= 0 && height < airframe.span) {
      this.stepForces.force.addScaledVector(this.up, weight * 0.18 * (1 - height / airframe.span));
    }

    // ── Thrust ──────────────────────────────────────────────────────────────
    const thrust = availableThrust(
      airframe,
      state.throttle,
      state.afterburnerLevel,
      atmos.density / 1.225
    );
    this.stepForces.force.addScaledVector(this.forward, thrust);

    // ── Gravity ─────────────────────────────────────────────────────────────
    this.stepForces.force.y -= weight;

    // ── Undercarriage ───────────────────────────────────────────────────────
    // Only solved when a wheel could plausibly reach: the strut springs are
    // stiff, and running them at altitude is wasted work.
    if (state.gearDown && height < airframe.span) {
      solveSuspension(
        {
          position: state.position,
          orientation: state.orientation,
          velocity: state.velocity,
          angularVelocity: state.angularVelocity,
          groundHeight,
          mass: airframe.mass,
          scale: spec.scale,
          brake: input.brake ? 1 : 0,
          steer: this.controls.rudder * 0.5 * (airspeed < 40 ? 1 : 0),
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
    state.rcsActive = this.rcs.applyRCS(state.angularVelocity, input, state.dynamicPressure, h) > 0.05;

    // Load factor is aerodynamic lift over weight. Gravity is deliberately
    // excluded: in steady level flight the *net* force is zero, so including it
    // would read 0 G straight and level instead of the 1 G a pilot feels.
    state.gForce = flow.lift / Math.max(1, weight);

    // ── Integrate ───────────────────────────────────────────────────────────
    integrateStep(state, this.stepForces, airframe.mass, airframe.inertia, h);

    // Orbital speeds are legitimate above the atmosphere; inside it, cap at a
    // generous multiple of the spec's quoted speed so a runaway cannot escape.
    const baseLimit = spec.speed * (1.25 + state.afterburnerLevel * 0.4);
    const speedLimit = altitudeMSL > 40_000 ? Math.max(baseLimit, 9_000) : baseLimit;
    if (!Number.isFinite(state.velocity.lengthSq())) state.velocity.set(0, 0, 0);
    else if (state.velocity.length() > speedLimit) state.velocity.setLength(speedLimit);

    // Re-entry heating, for the plasma glow.
    const heating = state.dynamicPressure * Math.pow(airspeed, 2.2);
    state.reentryGlow = THREE.MathUtils.clamp((heating - 5e6) / 2e8, 0, 1);

    void config;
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
    config: FlightConfig,
    groundHeight: number
  ): void {
    const contact = this.suspension.anyContact;

    if (state.crashed) {
      // Wreckage settles and stays put.
      state.velocity.multiplyScalar(0.94);
      state.angularVelocity.multiplyScalar(0.9);
      const floor = groundHeight + GEAR_CONTACT_DROP * spec.scale * 0.5;
      if (state.position.y < floor) state.position.y = floor;
      return;
    }

    // A belly arrival, a wing strike or flying into terrain: the fuselage is
    // below where the wheels would be, or the aircraft is not upright.
    const fuselageClearance = state.position.y - groundHeight;
    const upright = this.up.y > 0.35;
    const struck = fuselageClearance < GEAR_CONTACT_DROP * spec.scale * 0.35;

    if (struck && (!upright || !state.gearDown || state.impactSpeed > 12)) {
      if (!config.crashesEnabled) {
        state.position.y = groundHeight + GEAR_CONTACT_DROP * spec.scale;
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
      state.lastTouchdownOnRunway = Boolean(findRunway(state.position.x, state.position.z)?.onRunway);
      state.lastLandingScore = THREE.MathUtils.clamp(1 - state.impactSpeed / 9, 0, 1);
      state.landingReportTimer = 5;
    } else if (!contact && state.landed) {
      // A spring strut naturally unloads for individual integration steps. Do
      // not call that flight: require the entire gear to be clear of the surface
      // and the aircraft to be moving upward with meaningful flying speed. This
      // removes the ground/air flicker that produced repeated phantom landings
      // while parked in gusty weather.
      const restHeight = gearRestHeight(state.orientation, spec.scale, this.gearScratch);
      const clearOfGear = state.position.y - groundHeight > restHeight + 0.08 * spec.scale;
      const flyingAway = state.velocity.y > 0.5
        && state.airspeed > spec.takeoffSpeed * 0.72;
      if (clearOfGear && flyingAway) state.landed = false;
    }
    if (!contact) state.impactSpeed = 0;
  }

  private updateThrottle(
    state: FlightState,
    spec: AircraftSpec,
    input: FlightInput,
    config: FlightConfig,
    dt: number
  ): void {
    state.throttle = THREE.MathUtils.clamp(state.throttle + input.throttle * 0.8 * dt, 0, 1);

    // The burner needs the engine near military power and fuel in the tanks.
    const wantsBurner = input.afterburner && state.throttle > 0.55 && state.fuel > 0;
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
