import * as THREE from "three";
import type { AirframeModel } from "./AeroModel";
import { aeroCoefficients, type ControlDeflection } from "./Aerodynamics";

/**
 * Six-degree-of-freedom rigid-body integration at a fixed internal rate.
 *
 * Two properties matter here and neither was true before.
 *
 * **Determinism.** The step size is fixed, whatever the frame rate. A model
 * integrated at the display rate changes behaviour when the display rate
 * changes — the same input gives a different trajectory at 40 fps than at 120,
 * and a single long frame integrates one enormous step that throws the
 * aircraft somewhere new. That is the "jumps positions while flying" symptom
 * exactly. Here a long frame is consumed as several identical small steps, and
 * a very long frame is clamped rather than simulated, so the sim slows down
 * fractionally instead of teleporting.
 *
 * **Angular momentum.** Rotation is integrated as torque over the inertia
 * tensor, not by setting rates. The airframe therefore resists being rotated,
 * keeps rotating once it is, and is damped back by its own aerodynamics.
 */

/** Internal integration rate. 240 Hz keeps the stiff gear springs stable. */
export const PHYSICS_HZ = 240;
const FIXED_STEP = 1 / PHYSICS_HZ;
/**
 * Never simulate more than this much wall time in one frame.
 *
 * A tab that was backgrounded, a garbage-collection pause or a terrain hitch
 * can hand us a delta of several seconds. Simulating it honestly would fling
 * the aeroplane kilometres; clamping trades a moment of slow motion for a
 * world that stays continuous.
 */
const MAX_FRAME_SECONDS = 0.1;

export interface RigidBodyState {
  position: THREE.Vector3;
  orientation: THREE.Quaternion;
  velocity: THREE.Vector3;
  /** Body axes: x = pitch rate, y = yaw rate, z = roll rate. */
  angularVelocity: THREE.Vector3;
}

export interface StepForces {
  /** Total force in world axes, newtons. */
  force: THREE.Vector3;
  /** Total torque in body axes, newton-metres. */
  torque: THREE.Vector3;
}

const spin = new THREE.Quaternion();
const angularDelta = new THREE.Vector3();
const acceleration = new THREE.Vector3();
const angularMomentum = new THREE.Vector3();
const gyroscopicTorque = new THREE.Vector3();

/**
 * Advance one fixed step.
 *
 * Semi-implicit Euler: velocity is updated first and the new velocity is used
 * to move the body. It is one line different from explicit Euler and vastly
 * more stable for spring-damper systems like the undercarriage, which is what
 * lets the gear be stiff enough to hold the aircraft up without exploding.
 */
export function integrateStep(
  state: RigidBodyState,
  forces: StepForces,
  mass: number,
  inertia: THREE.Vector3,
  dt: number
): void {
  acceleration.copy(forces.force).divideScalar(Math.max(1, mass));
  state.velocity.addScaledVector(acceleration, dt);
  state.position.addScaledVector(state.velocity, dt);

  // Euler's rigid-body equation in principal axes:
  //   Iω̇ = τ - ω × (Iω)
  // The cross term matters whenever the three inertias differ (every aircraft):
  // it preserves angular momentum through coupled pitch/yaw/roll instead of
  // treating all three axes as unrelated flywheels.
  angularMomentum.set(
    inertia.x * state.angularVelocity.x,
    inertia.y * state.angularVelocity.y,
    inertia.z * state.angularVelocity.z
  );
  gyroscopicTorque.crossVectors(state.angularVelocity, angularMomentum);
  angularDelta.set(
    (forces.torque.x - gyroscopicTorque.x) / Math.max(1, inertia.x),
    (forces.torque.y - gyroscopicTorque.y) / Math.max(1, inertia.y),
    (forces.torque.z - gyroscopicTorque.z) / Math.max(1, inertia.z)
  );
  state.angularVelocity.addScaledVector(angularDelta, dt);

  // Integrate the quaternion from the body rates.
  const wx = state.angularVelocity.x * dt;
  const wy = state.angularVelocity.y * dt;
  const wz = state.angularVelocity.z * dt;
  const magnitude = Math.hypot(wx, wy, wz);
  if (magnitude > 1e-9) {
    const half = magnitude * 0.5;
    const sin = Math.sin(half) / magnitude;
    spin.set(wx * sin, wy * sin, wz * sin, Math.cos(half));
    state.orientation.multiply(spin).normalize();
  }
}

/**
 * Split a frame delta into fixed steps.
 *
 * The remainder is carried, so no time is lost or double-counted across
 * frames. Returns the number of steps to run.
 */
export class FixedStepClock {
  private accumulator = 0;

  /** Steps to run this frame, having banked the remainder. */
  consume(frameSeconds: number): number {
    if (!Number.isFinite(frameSeconds) || frameSeconds <= 0) return 0;
    this.accumulator += Math.min(frameSeconds, MAX_FRAME_SECONDS);
    const steps = Math.floor(this.accumulator / FIXED_STEP);
    this.accumulator -= steps * FIXED_STEP;
    return steps;
  }

  get step(): number {
    return FIXED_STEP;
  }

  reset(): void {
    this.accumulator = 0;
  }
}

/**
 * Accumulate the aerodynamic force and torque for the current flow state.
 *
 * Forces come out in world axes because that is where they are integrated;
 * moments stay in body axes because that is where the inertia tensor is
 * diagonal.
 */
export function accumulateAerodynamics(
  bodyAir: THREE.Vector3,
  orientation: THREE.Quaternion,
  angularVelocity: THREE.Vector3,
  airspeed: number,
  density: number,
  mach: number,
  airframe: AirframeModel,
  controls: ControlDeflection,
  out: StepForces,
  scratch: { lift: THREE.Vector3; drag: THREE.Vector3; side: THREE.Vector3 }
): { alpha: number; beta: number; stalled: boolean; dynamicPressure: number; lift: number } {
  const dynamicPressure = 0.5 * density * airspeed * airspeed;

  if (airspeed < 0.5) {
    return { alpha: 0, beta: 0, stalled: false, dynamicPressure, lift: 0 };
  }

  // Flow angles from the body-frame relative wind. The mesh faces +Z, so the
  // relative wind arrives along -Z in level flight.
  const alpha = Math.atan2(-bodyAir.y, Math.abs(bodyAir.z) + 1e-3);
  // Sideslip is the component along the *right* wing, and right is −X.
  const beta = Math.asin(THREE.MathUtils.clamp(-bodyAir.x / airspeed, -1, 1));

  // ── Axis conversion ───────────────────────────────────────────────────────
  // The coefficient set is written in the standard aerodynamic body frame
  // (x forward, y right, z down; p roll-right, q pitch-up, r yaw-right). The
  // engine frame is x left, y up, z forward, which inverts one of those three
  // senses:
  //
  //   ω.x > 0 rotates +Y toward +Z  → nose DOWN,       so q = -ω.x
  //   ω.z > 0 rotates −X toward −Y  → right wing DOWN, so p = +ω.z
  //   ω.y > 0 rotates +Z toward +X  → nose LEFT,       so r = -ω.y
  //
  // Both frames are now right-handed, so this mapping is a rotation. It was a
  // reflection while the engine frame put the right wing at +X — see BODY_RIGHT.
  //
  // Mixing the two frames is not a cosmetic error. With the pitch sense
  // flipped, a negative `cmAlpha` — the derivative that makes an aeroplane
  // statically stable — pitched the nose *up* as alpha increased. The airframe
  // then diverged instead of settling: alpha ran away past the stall, drag
  // ballooned, speed collapsed and the wing dropped. Every one of those is a
  // symptom of this one sign.
  const twoV = 2 * Math.max(1, airspeed);
  const p = (angularVelocity.z * airframe.span) / twoV;
  const q = (-angularVelocity.x * airframe.chord) / twoV;
  const r = (-angularVelocity.y * airframe.span) / twoV;

  const coefficients = aeroCoefficients(alpha, beta, p, q, r, mach, airframe, controls);
  const qS = dynamicPressure * airframe.wingArea;

  // Lift acts perpendicular to the relative wind, drag along it. Building both
  // from the actual airflow direction — rather than from the body's up axis —
  // is what makes a slipping or knife-edge aircraft behave correctly.
  scratch.drag.copy(bodyAir).normalize();
  scratch.lift.set(0, 1, 0).projectOnPlane(scratch.drag);
  if (scratch.lift.lengthSq() < 1e-6) scratch.lift.set(0, 1, 0);
  scratch.lift.normalize();
  // drag × lift, not lift × drag: with +Z forward and +Y up this gives −X, which
  // is where the right wing is, so a negative `cyBeta` pushes the aircraft away
  // from the sideslip as it should. Reversed, sideslip pushed *into* the slip and
  // full rudder produced a steady slip with no turn at all instead of a flat turn.
  scratch.side.crossVectors(scratch.drag, scratch.lift).normalize();

  out.force
    .addScaledVector(scratch.lift.applyQuaternion(orientation), qS * coefficients.cl)
    .addScaledVector(scratch.drag.applyQuaternion(orientation), -qS * coefficients.cd)
    .addScaledVector(scratch.side.applyQuaternion(orientation), qS * coefficients.cy);

  // Moments convert back through the same axis mapping: nose-up is a negative
  // torque about the engine's x axis, nose-right a negative torque about y, and
  // right-wing-down a positive torque about z.
  out.torque.x -= qS * airframe.chord * coefficients.cpitch;
  out.torque.y -= qS * airframe.span * coefficients.cyaw;
  out.torque.z += qS * airframe.span * coefficients.croll;

  return {
    alpha,
    beta,
    stalled: coefficients.stalled,
    dynamicPressure,
    lift: qS * coefficients.cl
  };
}
