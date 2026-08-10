import * as THREE from "three";

/**
 * Where an engine's exhaust actually leaves the aircraft.
 *
 * ## The invariant this exists to enforce
 *
 * The afterburner is not "attached near the aircraft". It originates inside a
 * specific engine, passes through the exact rendered vent, follows the actual
 * nozzle vector, and only then becomes a world-space gas flow.
 *
 * What the code did before was the weaker chain:
 *
 * ```
 *   aircraft model → approximately measured hardpoint → synthetic exhaust
 * ```
 *
 * A `hardpoint` was one `Vector3` plus a scalar `nozzleRadius` and an aspect
 * ratio. That is enough to put a plume roughly behind an aeroplane and not
 * enough to put it *through a vent*: it carries no orientation, so every engine
 * was assumed to point down body −Z; no aperture, so a flat rectangular F119
 * exit was approximated by a radius; no interior, so the brightest part of the
 * burner sat on the mouth instead of down the duct; and no pivot, so thrust
 * vectoring could not move the exhaust at all.
 *
 * `ExhaustPort` is the authored description of the physical opening, and
 * `ResolvedExhaustPort` is the single per-frame transform that every exhaust
 * layer consumes — plume, interior glow, heat haze, soot, wake. None of them
 * recompute nozzle placement, so none of them can disagree about where the
 * engine is.
 *
 * ## Frame
 *
 * Every value is in the aircraft's **normalised body frame**: after model
 * scaling, CG recentring and authoring-axis correction have been resolved.
 * Nothing here is a world coordinate, and nothing here is a fraction of
 * wingspan — those were the approximations this replaces.
 *
 * Body axes match the rest of the simulation: **+X right, +Y up, +Z forward**,
 * so an untilted engine exhausts along **−Z** (aft) — the same axis
 * `ExhaustSystem` has always used, and the reason the F-22's nozzles sit at a
 * negative Z.
 */

/** Cross-section of the physical opening. */
export type ApertureShape = "round" | "ellipse" | "rectangular" | "squircle";

export interface ExhaustPortVectoring {
  /** Rotation axis in body frame. Pitch vectoring is the X (wing) axis. */
  axis: THREE.Vector3;
  /**
   * Point the nozzle physically hinges about, body frame.
   *
   * Deliberately not the plume's centre. A vectoring nozzle pivots at its own
   * mechanical joint just forward of the exit, so the exit barely translates
   * while the jet swings through a large angle. Rotating the plume about its
   * distant centroid instead is what makes vectoring look like the whole effect
   * being waved around behind the aircraft.
   */
  pivot: THREE.Vector3;
  /** Deflection at full effector travel, radians. */
  maxDeflectionRad: number;
}

export interface ExhaustPort {
  id: string;
  /** Centre of the exit plane, body frame. */
  position: THREE.Vector3;
  /**
   * Rotation from the port's base axis to body axes.
   *
   * Identity means the engine exhausts straight aft. Canted engines, nacelles,
   * helicopters and VTAOL lift fans are why this is per-port rather than a
   * global assumption — generic effects consume the transform and never assume
   * F-22 geometry.
   */
  orientation: THREE.Quaternion;

  /** Exit aperture, metres. Not a radius: the F119 exit is a wide flat slot. */
  width: number;
  height: number;
  apertureShape: ApertureShape;

  /**
   * How far the duct runs forward of the exit plane, metres.
   *
   * The bright flame-holder belongs at the far end of this, inside the engine,
   * so that looking straight up the nozzle shows depth rather than a lamp
   * stuck on the mouth.
   */
  interiorDepth: number;

  /**
   * How far *forward* of the exit each product begins, metres.
   *
   * Positive is into the engine. The plume starts a few centimetres inside so
   * its density crosses the vent plane smoothly — far enough to hide the seam,
   * not so far that flame appears to originate inside solid fuselage.
   */
  plumeInset: number;
  glowInset: number;
  heatOriginInset: number;
  /** Negative: the wake begins *aft* of the exit, in air the jet has passed. */
  wakeOriginInset: number;

  vectoring?: ExhaustPortVectoring;

  /**
   * True when the aircraft's own GLTF already contains the visible nozzle.
   *
   * The model owns the physical nozzle skin. When this is set the effect layer
   * must not draw a second decorative ring, lip or petal assembly over it — it
   * owns only what is *inside*: incandescent duct, flame holder, burner light,
   * plume, shock cells, glow, heat and wake. Procedural nozzle hardware remains
   * as the fallback for assets that genuinely have no usable nozzle geometry.
   */
  modelOwnsExteriorNozzle: boolean;
}

/**
 * One port resolved into world space for this frame.
 *
 * The single source of truth every exhaust layer reads.
 */
export interface ResolvedExhaustPort {
  id: string;
  /**
   * Exit-plane centre in the aircraft's body frame, after vectoring.
   *
   * Layers that ride the airframe — the raymarched plume, the interior glow,
   * the procedural nozzle hardware — are parented to the body group and need
   * the body transform, not the world one. Layers whose products belong to the
   * atmosphere once emitted — soot, wake, heat — use the world fields. Both are
   * derived from the same deflection here so they cannot disagree.
   */
  bodyPosition: THREE.Vector3;
  bodyQuaternion: THREE.Quaternion;
  /** Exit-plane centre, world space, after vectoring. */
  worldPosition: THREE.Vector3;
  /** Unit vector the gas actually leaves along, world space, after vectoring. */
  worldDirection: THREE.Vector3;
  /** Full orientation, world space, after vectoring. */
  worldQuaternion: THREE.Quaternion;
  /** Aperture in world metres — i.e. including aircraft scale. */
  width: number;
  height: number;
  apertureShape: ApertureShape;
  /** Where the raymarched plume's density begins, world space. */
  plumeOrigin: THREE.Vector3;
  /** Where refraction begins, world space. */
  heatOrigin: THREE.Vector3;
  /** Where the clean wake begins, world space. */
  wakeOrigin: THREE.Vector3;
  /** Deflection actually applied this frame, radians. Signed. */
  deflectionRad: number;
  modelOwnsExteriorNozzle: boolean;
}

const AFT = new THREE.Vector3(0, 0, -1);

/**
 * Positive `nozzlePitch` commands nose-up, and a nozzle aft of the CG produces
 * nose-up by deflecting the jet **downward**.
 *
 * The physics already encodes this: `FlightDynamics` applies
 * `torque.x -= thrust · chord · sin(vectorAngle)`, and negative body-X torque is
 * nose-up. So the visual deflection has to be negative about the +X wing axis,
 * or the plume would swing the opposite way to the moment the aircraft is
 * actually feeling — the exact class of disagreement this whole file exists to
 * make impossible.
 */
const NOSE_UP_DEFLECTS_JET_DOWN = -1;

export function createExhaustPort(port: Partial<ExhaustPort> & { id: string }): ExhaustPort {
  return {
    position: new THREE.Vector3(),
    orientation: new THREE.Quaternion(),
    width: 0.6,
    height: 0.6,
    apertureShape: "round",
    interiorDepth: 0.9,
    plumeInset: 0.08,
    glowInset: 0.05,
    heatOriginInset: 0.02,
    wakeOriginInset: -0.6,
    modelOwnsExteriorNozzle: false,
    ...port
  };
}

const scratchQuat = new THREE.Quaternion();
const scratchDeflect = new THREE.Quaternion();
const scratchVec = new THREE.Vector3();
const scratchAxis = new THREE.Vector3();

/**
 * Resolve one port into world space.
 *
 * ```
 *   aircraft orientation × port base orientation × nozzle deflection
 * ```
 *
 * in that order, with the deflection taken about the port's own mechanical
 * pivot so the exit stays seated in its vent while the jet swings.
 *
 * @param nozzlePitch The authoritative effector position, −1..1. This is the
 *   *same* rate-limited mechanical state the physics integrates — see
 *   `EffectorDynamics`. There is deliberately no separate visual animation
 *   signal: a second one would drift out of step with the moment the aircraft
 *   is actually feeling.
 * @param scale Aircraft model scale.
 */
export function resolveExhaustPort(
  port: ExhaustPort,
  aircraftPosition: THREE.Vector3,
  aircraftOrientation: THREE.Quaternion,
  nozzlePitch: number,
  scale = 1,
  target?: ResolvedExhaustPort
): ResolvedExhaustPort {
  const out: ResolvedExhaustPort = target ?? {
    id: port.id,
    bodyPosition: new THREE.Vector3(),
    bodyQuaternion: new THREE.Quaternion(),
    worldPosition: new THREE.Vector3(),
    worldDirection: new THREE.Vector3(),
    worldQuaternion: new THREE.Quaternion(),
    width: 0,
    height: 0,
    apertureShape: port.apertureShape,
    plumeOrigin: new THREE.Vector3(),
    heatOrigin: new THREE.Vector3(),
    wakeOrigin: new THREE.Vector3(),
    deflectionRad: 0,
    modelOwnsExteriorNozzle: port.modelOwnsExteriorNozzle
  };
  out.id = port.id;
  out.apertureShape = port.apertureShape;
  out.modelOwnsExteriorNozzle = port.modelOwnsExteriorNozzle;

  // ── Deflection, in body frame ───────────────────────────────────────────
  const vectoring = port.vectoring;
  let deflection = 0;
  if (vectoring && Number.isFinite(nozzlePitch)) {
    deflection =
      NOSE_UP_DEFLECTS_JET_DOWN
      * THREE.MathUtils.clamp(nozzlePitch, -1, 1)
      * vectoring.maxDeflectionRad;
  }
  out.deflectionRad = deflection;

  if (deflection !== 0 && vectoring) {
    scratchAxis.copy(vectoring.axis).normalize();
    scratchDeflect.setFromAxisAngle(scratchAxis, deflection);
  } else {
    scratchDeflect.identity();
  }

  // Exit position, swung about the mechanical pivot rather than translated.
  scratchVec.copy(port.position);
  if (vectoring && deflection !== 0) {
    scratchVec.sub(vectoring.pivot).applyQuaternion(scratchDeflect).add(vectoring.pivot);
  }
  out.bodyPosition.copy(scratchVec);
  scratchVec.multiplyScalar(scale).applyQuaternion(aircraftOrientation);
  out.worldPosition.copy(aircraftPosition).add(scratchVec);

  // Orientation: deflection × port base, in body frame…
  out.bodyQuaternion.copy(scratchDeflect).multiply(scratchQuat.copy(port.orientation));
  // …then carried into the world by the airframe.
  out.worldQuaternion.copy(aircraftOrientation).multiply(out.bodyQuaternion);
  out.worldDirection.copy(AFT).applyQuaternion(out.worldQuaternion).normalize();

  out.width = port.width * scale;
  out.height = port.height * scale;

  // Product origins, offset along the resolved axis. Insets are *forward* of
  // the exit, i.e. against the exhaust direction.
  out.plumeOrigin
    .copy(out.worldPosition)
    .addScaledVector(out.worldDirection, -port.plumeInset * scale);
  out.heatOrigin
    .copy(out.worldPosition)
    .addScaledVector(out.worldDirection, -port.heatOriginInset * scale);
  out.wakeOrigin
    .copy(out.worldPosition)
    .addScaledVector(out.worldDirection, -port.wakeOriginInset * scale);

  return out;
}

/** Interior (flame-holder) position: the far end of the duct, inside. */
export function interiorOrigin(
  port: ExhaustPort,
  resolved: ResolvedExhaustPort,
  scale = 1,
  target = new THREE.Vector3()
): THREE.Vector3 {
  return target
    .copy(resolved.worldPosition)
    .addScaledVector(resolved.worldDirection, -port.interiorDepth * scale);
}

/**
 * Effective radius for layers that still want one number.
 *
 * The aperture is the truth; this is a compatibility shim for the parts of the
 * plume shader that are still parameterised by a radius, and is the *mean*
 * half-dimension so a wide flat slot does not become a large circle.
 */
export function apertureRadius(port: { width: number; height: number }): number {
  return (port.width + port.height) * 0.25;
}

/** Width ÷ height. 1 is axisymmetric. */
export function apertureAspect(port: { width: number; height: number }): number {
  return port.height > 1e-6 ? port.width / port.height : 1;
}
