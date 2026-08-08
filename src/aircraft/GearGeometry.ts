import * as THREE from "three";

/**
 * The undercarriage, described once.
 *
 * These numbers were previously duplicated: `AircraftVisuals.buildGear` drew
 * legs 5.5 units long carrying tyres 2.2 units in radius, while
 * `FlightDynamics.handleGround` rested the fuselage origin 6 units above the
 * ground. The wheels therefore hung 1.7 units *below* the runway and the
 * aeroplane taxied with its tyres buried in the pavement.
 *
 * Everything is expressed per unit of `AircraftSpec.scale`; multiply by the
 * spec's scale to get metres.
 */

/** Strut length from the fuselage attachment down to the axle. */
export const GEAR_LEG_LENGTH = 5.5;
/** Tyre centreline radius. */
export const GEAR_WHEEL_RADIUS = 1.5;
/** Tyre cross-section radius; the torus reaches this far past the centreline. */
export const GEAR_TYRE_TUBE = 0.7;

/**
 * Distance from the aircraft origin straight down to where rubber meets road.
 *
 * This is the single number that has to agree between the model and the
 * physics, and it is derived rather than typed so it cannot drift again.
 */
export const GEAR_CONTACT_DROP = GEAR_LEG_LENGTH + GEAR_WHEEL_RADIUS + GEAR_TYRE_TUBE;

/**
 * Where each wheel touches, in aircraft-body axes, per unit scale.
 *
 * A tricycle layout: one nose wheel well forward, two mains just behind the
 * centre of gravity. Keeping all three lets ground contact respond to attitude
 * — on rotation the mains stay planted while the nose wheel lifts — instead of
 * pinning one arbitrary point to the surface.
 */
export const GEAR_CONTACT_POINTS: readonly THREE.Vector3[] = [
  new THREE.Vector3(0, -GEAR_CONTACT_DROP, 16),
  new THREE.Vector3(-6, -GEAR_CONTACT_DROP, -4),
  new THREE.Vector3(6, -GEAR_CONTACT_DROP, -4)
];

/**
 * How far the origin must rise for the lowest wheel to rest exactly on a
 * horizontal surface, given the aircraft's current attitude.
 *
 * With the aeroplane level this is simply `GEAR_CONTACT_DROP * scale`. Pitched
 * nose-high for rotation it shrinks toward the main gear's contribution alone,
 * which is what keeps the mains on the tarmac through the rotation rather than
 * driving the tail through it.
 */
export function gearRestHeight(
  orientation: THREE.Quaternion,
  scale: number,
  scratch = new THREE.Vector3()
): number {
  let lowest = 0;
  for (const point of GEAR_CONTACT_POINTS) {
    const y = scratch.copy(point).multiplyScalar(scale).applyQuaternion(orientation).y;
    if (y < lowest) lowest = y;
  }
  return -lowest;
}
