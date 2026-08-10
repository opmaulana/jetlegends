import * as THREE from "three";

/**
 * World directions and points, projected into the view.
 *
 * ## What this is for right now
 *
 * The flight path marker. A pilot needs to know two different things about the
 * aeroplane and they are routinely tens of degrees apart:
 *
 * ```
 *        +          where the nose is pointing
 *
 *
 *              ○    where the aircraft is actually going
 * ```
 *
 * At low alpha those two symbols sit on top of each other and the distinction
 * does not arise. In a banked turn, a slip, a flare, or anywhere near the high-
 * alpha regime this aircraft exists to fly, they separate — and the gap *is* the
 * manoeuvre. Without a marker for the second one the player has no way to see
 * that the aeroplane is pointed 60° up and travelling nearly level, which is the
 * single most important fact about their situation at that moment.
 *
 * ## Why it is a direction, not a screen position
 *
 * The marker is placed by projecting the aircraft's **velocity vector** — real
 * world-space motion, taken from the authoritative flight state. It is not
 * pinned to the centre of the screen, not derived from where the camera is
 * looking, and not faked from pitch. A marker computed from the view would move
 * when the player dragged the camera, which would make it a decoration that lies
 * rather than an instrument.
 *
 * ## Deliberately general
 *
 * Target boxes, off-screen cueing arrows, a boresight cross and impact cues are
 * all the same operation: take a world direction or point, decide where it lands
 * on screen, and say whether it is in front of the viewer at all. So this is
 * written once, generally, rather than as a bespoke calculation inside the HUD.
 * It stops at projection — nothing here knows what a weapon is, and it should
 * not grow to.
 */

/** Where something landed on screen, and whether it is worth drawing. */
export interface ScreenPoint {
  /** Normalised device coordinates: −1..1, x right, y up. */
  x: number;
  y: number;
  /**
   * True when the point is in front of the camera.
   *
   * The projection of a point *behind* the viewer is mathematically valid and
   * completely wrong to draw: it appears mirrored on the opposite side of the
   * screen, so a flight path marker for an aircraft flying away from the camera
   * would sit confidently in front of the nose. Every consumer has to check
   * this, which is why it is not optional.
   */
  visible: boolean;
  /**
   * Angle between the camera's forward axis and the direction, radians.
   *
   * Useful for fading a symbol out toward the edge of the view, and for deciding
   * when to swap a marker for an off-screen arrow.
   */
  angle: number;
}

export function createScreenPoint(): ScreenPoint {
  return { x: 0, y: 0, visible: false, angle: 0 };
}

const scratchDirection = new THREE.Vector3();
const scratchCameraForward = new THREE.Vector3();
const scratchLocal = new THREE.Vector3();

/**
 * Project a world-space *direction* into the view.
 *
 * A direction rather than a point, because that is what a velocity vector is:
 * the flight path marker belongs at infinity along the direction of travel, not
 * at some arbitrary distance in front of the aircraft. Placing it at a fixed
 * range would make it drift across the screen as the aircraft accelerated, for
 * no reason the pilot could account for.
 *
 * @param direction Any non-zero world direction; normalised internally, and the
 *   caller's vector is never modified.
 * @param out Reused between frames — the HUD path allocates nothing.
 */
export function projectDirection(
  direction: THREE.Vector3,
  camera: THREE.Camera,
  out: ScreenPoint = createScreenPoint()
): ScreenPoint {
  const lengthSq = direction.lengthSq();
  if (!(lengthSq > 1e-9)) {
    out.x = 0;
    out.y = 0;
    out.visible = false;
    out.angle = Math.PI;
    return out;
  }

  scratchDirection.copy(direction).multiplyScalar(1 / Math.sqrt(lengthSq));

  // Angle off the view axis, measured before projecting. Three's cameras look
  // down their local −Z.
  camera.updateMatrixWorld();
  scratchCameraForward.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const alignment = THREE.MathUtils.clamp(scratchDirection.dot(scratchCameraForward), -1, 1);
  out.angle = Math.acos(alignment);

  // Into camera space, where "in front" is simply a negative z.
  scratchLocal
    .copy(scratchDirection)
    .applyQuaternion(camera.quaternion.clone().invert());
  if (scratchLocal.z >= -1e-6) {
    // Behind, or exactly side-on. Project it anyway so a caller drawing an
    // off-screen cue has a direction to point at, but say plainly that it is not
    // in front — see `visible`.
    out.visible = false;
  } else {
    out.visible = true;
  }

  // A point one unit along the direction is enough: projection is scale
  // invariant along a ray, which is exactly why a direction can stand in for
  // something at infinity.
  scratchDirection.add(camera.position);
  scratchDirection.project(camera);
  out.x = scratchDirection.x;
  out.y = scratchDirection.y;
  return out;
}

/**
 * Convert normalised device coordinates into CSS percentages.
 *
 * Percentages rather than pixels so the HUD scales with the viewport without
 * anything having to observe a resize.
 */
export function ndcToPercent(point: ScreenPoint): { left: number; top: number } {
  return {
    left: (point.x * 0.5 + 0.5) * 100,
    // NDC y runs up, CSS runs down.
    top: (0.5 - point.y * 0.5) * 100
  };
}
