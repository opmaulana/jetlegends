import * as THREE from "three";
import type { AirframeModel } from "./AeroModel";

/**
 * The undercarriage, described once, in metres.
 *
 * These numbers were previously duplicated: `AircraftVisuals.buildGear` drew
 * legs 5.5 units long carrying tyres 2.2 units in radius, while
 * `FlightDynamics.handleGround` rested the fuselage origin 6 units above the
 * ground. The wheels therefore hung 1.7 units *below* the runway and the
 * aeroplane taxied with its tyres buried in the pavement.
 *
 * Deriving them from one another fixed that, but left a second, much larger
 * disagreement: the constants were in the procedural model's authoring units,
 * where a fighter is 62 units long, while `buildAirframe` sizes that same
 * aircraft at a **10 m span**. The gear was therefore about six times too big
 * for the aeroplane the physics was actually flying — the nose wheel sat 17 m
 * ahead of the centre of gravity on an airframe with a 10 m wingspan, so every
 * ground contact handed the suspension solver moment arms belonging to a
 * different aircraft, and the fuselage rested 8.5 m above the tarmac looking
 * like it was up on stilts.
 *
 * Everything here is now derived from the airframe, so the model, the physics
 * and the world are all in the same units and cannot drift apart again.
 */

/**
 * Proportions as fractions of wingspan, taken from real tricycle fighters.
 *
 * An F-14 has a 19.5 m span, a 5.0 m main-gear track and a 7.0 m wheelbase with
 * the mains sitting just aft of the centre of gravity — which is where these
 * ratios come from.
 */
const DROP_PER_SPAN = 0.135;
const NOSE_AHEAD_PER_SPAN = 0.34;
const MAIN_TRACK_PER_SPAN = 0.125;
const MAIN_BEHIND_PER_SPAN = 0.04;

/** How the total drop splits into strut, wheel and tyre, for the model. */
const LEG_FRACTION = 0.62;
const WHEEL_FRACTION = 0.28;
const TYRE_FRACTION = 0.1;

export interface GearLayout {
  /**
   * Distance from the aircraft origin straight down to where rubber meets road,
   * metres.
   *
   * This is the single number that has to agree between the model and the
   * physics, and it is derived rather than typed so it cannot drift again.
   */
  contactDrop: number;
  /**
   * Where each wheel touches, in aircraft-body axes, metres: nose, left, right.
   *
   * A tricycle layout: one nose wheel well forward, two mains just behind the
   * centre of gravity. Keeping all three lets ground contact respond to attitude
   * — on rotation the mains stay planted while the nose wheel lifts — instead of
   * pinning one arbitrary point to the surface.
   */
  points: readonly THREE.Vector3[];
  /** Strut length from the fuselage attachment down to the axle, metres. */
  legLength: number;
  /** Tyre centreline radius, metres. */
  wheelRadius: number;
  /** Tyre cross-section radius; the torus reaches this far past the centreline. */
  tyreTube: number;
}

const layouts = new WeakMap<AirframeModel, GearLayout>();

/**
 * The undercarriage for an airframe.
 *
 * Cached against the airframe, which is itself built once per spec, so the
 * vectors are stable and callers may hold onto them.
 */
export function gearLayoutFor(airframe: AirframeModel): GearLayout {
  const cached = layouts.get(airframe);
  if (cached) return cached;

  const span = Math.max(1, airframe.span);
  const contactDrop = span * DROP_PER_SPAN;
  const layout: GearLayout = {
    contactDrop,
    points: [
      new THREE.Vector3(0, -contactDrop, span * NOSE_AHEAD_PER_SPAN),
      new THREE.Vector3(-span * MAIN_TRACK_PER_SPAN, -contactDrop, -span * MAIN_BEHIND_PER_SPAN),
      new THREE.Vector3(span * MAIN_TRACK_PER_SPAN, -contactDrop, -span * MAIN_BEHIND_PER_SPAN)
    ],
    legLength: contactDrop * LEG_FRACTION,
    wheelRadius: contactDrop * WHEEL_FRACTION,
    tyreTube: contactDrop * TYRE_FRACTION
  };

  layouts.set(airframe, layout);
  return layout;
}

/**
 * Override the derived layout with one measured from a real model.
 *
 * `gearLayoutFor` can only assume proportions. A rigged glTF knows exactly
 * where its wheels are, and registering that here means the physics rests the
 * aircraft on the undercarriage the player can actually see rather than on a
 * plausible approximation of it — without threading a second layout through
 * every `update` signature.
 */
export function setGearLayout(airframe: AirframeModel, layout: GearLayout): void {
  layouts.set(airframe, layout);
}

/**
 * How far the origin must rise for the lowest wheel to rest exactly on a
 * horizontal surface, given the aircraft's current attitude.
 *
 * With the aeroplane level this is simply `contactDrop`. Pitched nose-high for
 * rotation it shrinks toward the main gear's contribution alone, which is what
 * keeps the mains on the tarmac through the rotation rather than driving the
 * tail through it.
 */
export function gearRestHeight(
  layout: GearLayout,
  orientation: THREE.Quaternion,
  scratch = new THREE.Vector3()
): number {
  let lowest = 0;
  for (const point of layout.points) {
    const y = scratch.copy(point).applyQuaternion(orientation).y;
    if (y < lowest) lowest = y;
  }
  return -lowest;
}
