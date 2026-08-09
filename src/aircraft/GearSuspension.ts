import * as THREE from "three";
import type { GearLayout } from "./GearGeometry";

/**
 * Oleo-strut undercarriage: three independent sprung wheels.
 *
 * The previous ground handling was kinematic — on contact the fuselage was
 * teleported to a fixed height, its attitude forced level and its angular
 * velocity zeroed. Nothing about it was physical, so the aeroplane could not
 * settle onto its gear, could not pitch back on rotation, and snapped rather
 * than rolled when it touched down.
 *
 * Each strut here is a spring and a damper in parallel. The spring carries the
 * weight, the damper stops it bouncing, and because the three struts push at
 * three different points they also generate the pitch and roll moments that
 * hold the aircraft in its ground attitude. A nose-high rotation, a wing-low
 * touchdown and a settling compression all fall out of that rather than being
 * special-cased.
 */

export interface WheelState {
  /** Metres of strut travel currently used, 0 (extended) to `maxTravel`. */
  compression: number;
  /** True while this wheel carries load. */
  contact: boolean;
}

export interface SuspensionResult {
  /** Net force from all wheels, world axes, newtons. */
  force: THREE.Vector3;
  /** Net torque about the centre of gravity, body axes, newton-metres. */
  torque: THREE.Vector3;
  /** True while any wheel is loaded. */
  anyContact: boolean;
  /** Hardest vertical closing speed seen this step, m/s — for landing grading. */
  impactSpeed: number;
}

/** Nose, left main, right main — the tricycle every layout describes. */
const WHEEL_COUNT = 3;

/**
 * Rebound damping as a fraction of compression damping.
 *
 * An oleo meters fluid far more freely on the way in than on the way out, so
 * the strut swallows the arrival and then extends slowly instead of flinging
 * the aircraft back up.
 */
const REBOUND_DAMPING_RATIO = 0.45;

/** Ceiling on one wheel's normal force, as a multiple of its static load. */
const PEAK_LOAD_FACTOR = 12;

export function createWheelStates(): WheelState[] {
  return Array.from({ length: WHEEL_COUNT }, () => ({ compression: 0, contact: false }));
}

const scratchOffset = new THREE.Vector3();
const scratchWorld = new THREE.Vector3();
const scratchVelocity = new THREE.Vector3();
const scratchForce = new THREE.Vector3();
const scratchTorque = new THREE.Vector3();
const scratchNormal = new THREE.Vector3(0, 1, 0);
const scratchInverse = new THREE.Quaternion();
const scratchBodyForce = new THREE.Vector3();
const scratchLateral = new THREE.Vector3();
const scratchWheelRight = new THREE.Vector3();

export interface SuspensionInput {
  position: THREE.Vector3;
  orientation: THREE.Quaternion;
  velocity: THREE.Vector3;
  /** Body-axis angular velocity: x pitch, y yaw, z roll. */
  angularVelocity: THREE.Vector3;
  groundHeight: number;
  mass: number;
  /** Where the wheels are and how far they hang, in metres. */
  layout: GearLayout;
  /** 0..1 wheel braking, applied to every wheel. */
  brake: number;
  /**
   * -1..1 extra braking biased to one side, for differential braking.
   *
   * Negative drags the left main, which swings the nose left. This is how a
   * real aeroplane makes a tight turn on the ground once the nose wheel has run
   * out of angle, and it is the only way to pivot at taxi speed.
   */
  brakeDifferential: number;
  /** Nosewheel steering angle, radians. */
  steer: number;
  gearDown: boolean;
}

/**
 * Integrate one step of the undercarriage.
 *
 * Strut stiffness is sized from the aircraft's own weight so that static
 * compression lands near a third of available travel whatever the aeroplane
 * masses — the same proportion a real oleo is charged to. Damping is set near
 * critical, because an undamped strut turns every landing into a pogo.
 */
export function solveSuspension(
  input: SuspensionInput,
  wheels: WheelState[],
  out: SuspensionResult
): SuspensionResult {
  out.force.set(0, 0, 0);
  out.torque.set(0, 0, 0);
  out.anyContact = false;
  out.impactSpeed = 0;

  if (!input.gearDown) {
    for (const wheel of wheels) {
      wheel.compression = 0;
      wheel.contact = false;
    }
    return out;
  }

  const points = input.layout.points;
  // Oleo travel scales with the leg it lives in, so a big aeroplane gets a long
  // soft stroke and a small one a short firm stroke.
  const maxTravel = Math.max(0.08, input.layout.legLength * 0.35);
  const perWheelLoad = (input.mass * 9.81) / points.length;
  // Static compression at one third of travel gives k = load / (travel/3).
  const stiffness = perWheelLoad / (maxTravel / 3);
  // Slightly under critical: firm, with just enough give to absorb a firm
  // arrival without rebounding the aircraft back into the air.
  const damping = 0.85 * 2 * Math.sqrt(stiffness * (input.mass / points.length));

  scratchInverse.copy(input.orientation).invert();

  for (let index = 0; index < points.length; index += 1) {
    const wheel = wheels[index];
    scratchOffset.copy(points[index]);

    // Contact point in world space, and the velocity of that specific point —
    // which includes the rotational term, so a pitching aircraft's tail wheel
    // is correctly moving faster than its centre of gravity.
    scratchWorld.copy(scratchOffset).applyQuaternion(input.orientation);
    const contactY = input.position.y + scratchWorld.y;
    const penetration = input.groundHeight - contactY;

    if (penetration <= 0) {
      wheel.compression = Math.max(0, wheel.compression - maxTravel * 0.25);
      wheel.contact = false;
      continue;
    }

    wheel.contact = true;
    out.anyContact = true;
    wheel.compression = Math.min(maxTravel, penetration);

    // v = v_cg + ω × r, with ω rotated out of body axes into the world.
    scratchVelocity.copy(input.angularVelocity).applyQuaternion(input.orientation);
    scratchVelocity.cross(scratchWorld).add(input.velocity);

    const closing = -scratchVelocity.y;
    if (closing > out.impactSpeed) out.impactSpeed = closing;

    // Spring carries the weight; the damper resists strut motion in *both*
    // directions, and the total is capped.
    //
    // Damping only the compression stroke makes the strut a spring that returns
    // everything it stores, and the uncapped damper term adds an upward impulse
    // on top: a 17 m/s arrival rebounded at 34 m/s, gaining energy and throwing
    // the aircraft a hundred metres back into the air. A real oleo meters fluid
    // on the way out too, which is exactly why aeroplanes do not bounce, and its
    // blow-off valve is what the clamp stands in for.
    const spring = stiffness * wheel.compression;
    const damper = damping * (closing > 0 ? closing : closing * REBOUND_DAMPING_RATIO);
    const normalForce = THREE.MathUtils.clamp(spring + damper, 0, perWheelLoad * PEAK_LOAD_FACTOR);

    scratchForce.copy(scratchNormal).multiplyScalar(normalForce);

    // ── Tyre friction ───────────────────────────────────────────────────────
    // Split the ground-plane velocity into rolling and lateral components. The
    // tyre resists sideways motion hard — that is what keeps the aircraft
    // tracking the centreline instead of sliding — and resists rolling only
    // gently, unless the brakes are on.
    scratchLateral.set(scratchVelocity.x, 0, scratchVelocity.z);

    // The nose wheel steers; the mains always roll straight ahead.
    const steer = index === 0 ? input.steer : 0;
    // Rotate the wheel's rolling direction into world space.
    scratchBodyForce.set(Math.sin(steer), 0, Math.cos(steer)).applyQuaternion(input.orientation);
    scratchBodyForce.y = 0;
    if (scratchBodyForce.lengthSq() > 1e-6) scratchBodyForce.normalize();

    const rolling = scratchLateral.dot(scratchBodyForce);
    // Tyre force is governed by *slip angle*, not by wind velocity and not by
    // two independent world-X/world-Z drags. Build the wheel's right axis in
    // the pavement plane, project the contact-patch velocity onto it, and use a
    // load-scaled cornering stiffness. This is why a heavy fighter tracks the
    // centreline in a crosswind: a small sideways slip develops a large tyre
    // reaction, capped by the weight actually carried on that wheel.
    scratchWheelRight.set(scratchBodyForce.z, 0, -scratchBodyForce.x);
    const lateralSpeed = scratchLateral.dot(scratchWheelRight);
    const slipAngle = Math.atan2(lateralSpeed, Math.max(2, Math.abs(rolling)));

    // Differential braking drags one main and swings the nose toward it. The
    // nose wheel is deliberately excluded — braking it would just stop the
    // aircraft rather than turn it.
    const bias = index === 1 ? Math.max(0, -input.brakeDifferential)
      : index === 2 ? Math.max(0, input.brakeDifferential)
        : 0;
    const wheelBrake = Math.min(1, input.brake + bias);

    // Coulomb limits, both capped by the load actually on this wheel. Cornering
    // stiffness scales with normal load, so a heavier aircraft gains tyre force
    // along with the extra aerodynamic area and inertia it carries.
    const lateralGrip = normalForce * 1.05;
    const corneringForce = THREE.MathUtils.clamp(
      -slipAngle * normalForce * 14,
      -lateralGrip,
      lateralGrip
    );
    const rollingDrag = normalForce * (0.022 + 0.72 * wheelBrake);

    scratchForce.addScaledVector(scratchWheelRight, corneringForce);
    scratchForce.x -= scratchBodyForce.x * Math.sign(rolling) * Math.min(rollingDrag, Math.abs(rolling) * 400);
    scratchForce.z -= scratchBodyForce.z * Math.sign(rolling) * Math.min(rollingDrag, Math.abs(rolling) * 400);

    // ── Nose-wheel scrub ────────────────────────────────────────────────────
    // A steered tyre drags the nose round even with almost no slip velocity to
    // react against. Modelling grip alone meant steering did nothing until the
    // aircraft was already rolling fast enough to generate slip — the whole
    // friction block used to sit behind a `groundSpeed > 0.01` gate, so a parked
    // aeroplane had literally zero steering authority and could not be turned
    // on the tarmac at all. The force acts sideways at the nose contact, and
    // r × F below turns it into the yaw moment that actually steers.
    if (index === 0 && steer !== 0) {
      const scrub = Math.sin(steer) * Math.min(normalForce * 0.55, lateralGrip);
      scratchForce.addScaledVector(scratchWheelRight, scrub);
    }

    out.force.add(scratchForce);

    // Torque about the CG: r × F, taken back into body axes so it can be
    // divided by the inertia tensor alongside the aerodynamic moments.
    scratchTorque.copy(scratchWorld).cross(scratchForce).applyQuaternion(scratchInverse);
    out.torque.add(scratchTorque);
  }

  return out;
}

export function createSuspensionResult(): SuspensionResult {
  return {
    force: new THREE.Vector3(),
    torque: new THREE.Vector3(),
    anyContact: false,
    impactSpeed: 0
  };
}
