import * as THREE from "three";
import { GEAR_CONTACT_POINTS } from "./GearGeometry";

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

export function createWheelStates(): WheelState[] {
  return GEAR_CONTACT_POINTS.map(() => ({ compression: 0, contact: false }));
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

export interface SuspensionInput {
  position: THREE.Vector3;
  orientation: THREE.Quaternion;
  velocity: THREE.Vector3;
  /** Body-axis angular velocity: x pitch, y yaw, z roll. */
  angularVelocity: THREE.Vector3;
  groundHeight: number;
  mass: number;
  scale: number;
  /** 0..1 wheel braking. */
  brake: number;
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

  const maxTravel = 0.42 * input.scale;
  const perWheelLoad = (input.mass * 9.81) / GEAR_CONTACT_POINTS.length;
  // Static compression at one third of travel gives k = load / (travel/3).
  const stiffness = perWheelLoad / (maxTravel / 3);
  // Slightly under critical: firm, with just enough give to absorb a firm
  // arrival without rebounding the aircraft back into the air.
  const damping = 0.85 * 2 * Math.sqrt(stiffness * (input.mass / GEAR_CONTACT_POINTS.length));

  scratchInverse.copy(input.orientation).invert();

  for (let index = 0; index < GEAR_CONTACT_POINTS.length; index += 1) {
    const wheel = wheels[index];
    scratchOffset.copy(GEAR_CONTACT_POINTS[index]).multiplyScalar(input.scale);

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

    // Spring carries the weight; damper resists the closing rate. The damper is
    // one-sided — a strut pushes, it never pulls the aircraft back down.
    const spring = stiffness * wheel.compression;
    const damper = damping * Math.max(0, closing);
    const normalForce = Math.max(0, spring + damper);

    scratchForce.copy(scratchNormal).multiplyScalar(normalForce);

    // ── Tyre friction ───────────────────────────────────────────────────────
    // Split the ground-plane velocity into rolling and lateral components. The
    // tyre resists sideways motion hard — that is what keeps the aircraft
    // tracking the centreline instead of sliding — and resists rolling only
    // gently, unless the brakes are on.
    scratchLateral.set(scratchVelocity.x, 0, scratchVelocity.z);
    const groundSpeed = scratchLateral.length();
    if (groundSpeed > 0.01) {
      // The nose wheel steers; the mains always roll straight ahead.
      const steer = index === 0 ? input.steer : 0;
      const forwardX = Math.sin(steer);
      const forwardZ = Math.cos(steer);
      // Rotate the wheel's rolling direction into world space.
      scratchBodyForce.set(forwardX, 0, forwardZ).applyQuaternion(input.orientation);
      scratchBodyForce.y = 0;
      if (scratchBodyForce.lengthSq() > 1e-6) scratchBodyForce.normalize();

      const rolling = scratchLateral.dot(scratchBodyForce);
      // Lateral slip is whatever is left once the rolling component is removed.
      const slipX = scratchLateral.x - scratchBodyForce.x * rolling;
      const slipZ = scratchLateral.z - scratchBodyForce.z * rolling;

      // Coulomb limits, both capped by the load actually on this wheel.
      const lateralGrip = Math.min(normalForce * 0.85, Math.abs(slipX + slipZ) * 900 + normalForce * 0.2);
      const rollingDrag = normalForce * (0.022 + 0.72 * input.brake);

      scratchForce.x -= Math.sign(slipX) * Math.min(lateralGrip, Math.abs(slipX) * 1200);
      scratchForce.z -= Math.sign(slipZ) * Math.min(lateralGrip, Math.abs(slipZ) * 1200);
      scratchForce.x -= scratchBodyForce.x * Math.sign(rolling) * Math.min(rollingDrag, Math.abs(rolling) * 400);
      scratchForce.z -= scratchBodyForce.z * Math.sign(rolling) * Math.min(rollingDrag, Math.abs(rolling) * 400);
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
