import * as THREE from "three";
import type { AirframeModel } from "../AeroModel";
import type { EffectorState } from "./EffectorDynamics";

/**
 * Decides which surfaces produce the moments the control law asked for.
 *
 * ## The problem this solves
 *
 * The flight model used to think in three channels — pitch drives the elevator,
 * roll drives the aileron, yaw drives the rudder — while the aircraft on screen
 * has two all-moving stabilators, two flaperons, two canted rudders and a pair
 * of vectoring nozzles. The mapping between them was nothing at all, and the
 * consequence was not cosmetic: an aircraft whose pitch axis is one abstract
 * "elevator" cannot lose roll authority at high alpha while keeping pitch, and
 * cannot hand pitch over to the engines when the wing stops working. Both are
 * central to how this aeroplane actually flies.
 *
 * So: the law states demands, and the allocator decides who does the work.
 *
 * ## The blend that makes high-alpha flight possible
 *
 * Aerodynamic surfaces are levers on dynamic pressure and thrust vectoring is
 * not. As q̄ collapses — low speed, or deep post-stall where the flow over the
 * tails has separated — the surfaces run out of authority while the nozzles are
 * completely unaffected, because they are pushing against the engine's exhaust
 * rather than against the air. Shifting the pitch demand toward the nozzles as
 * that happens is the whole reason a thrust-vectoring fighter can still point
 * its nose at 60° alpha and 90 kt.
 *
 * The share is scheduled on both, and it is a share of the *demand*, not an
 * addition to it: at high speed the surfaces do essentially all of the work and
 * the nozzles idle; at the bottom the nozzles carry most of the pitch axis.
 *
 * ## Pitch only
 *
 * The F119 installation uses two-dimensional nozzles: they vector in pitch and
 * nothing else. There is no yaw vectoring and no roll vectoring, and inventing
 * either would make the difficult, interesting part of high-alpha flying —
 * pointing the aircraft in yaw with the wing stalled — trivially easy. Roll and
 * yaw at high alpha have to come from differential tails, rudders and sideslip,
 * which is what makes them worth flying.
 */

/**
 * What the control law wants, per axis, each -1..1.
 *
 * Flap droop is deliberately absent. High-lift devices already have their own
 * channel through to the lift and drag coefficients, and routing them through
 * here as well would count them twice — once as a symmetric flaperon deflection
 * producing a pitch moment, and again as `controls.flaps`.
 */
export interface ControlDemand {
  pitch: number;
  roll: number;
  yaw: number;
}

/** Flow state the allocation schedule reads. */
export interface AllocationFlow {
  /** Angle of attack, radians. */
  alpha: number;
  /** Normalised dynamic pressure, 0..1 — see `dynamicPressureRatio`. */
  dynamicPressureRatio: number;
}

/**
 * Share of the pitch demand handed to the nozzles rather than the surfaces.
 *
 * Two independent reasons to shift work aft, taken as whichever is larger: the
 * aircraft is slow, or the flow has separated. They are not the same condition —
 * a Cobra at 300 kt has attached-flow dynamic pressure and utterly separated
 * tails — and an allocator that only watched speed would leave the aircraft with
 * no pitch authority at exactly the moment it needs it most.
 */
export function thrustVectorShare(flow: AllocationFlow, airframe: AirframeModel): number {
  if (airframe.thrustVectorDegrees <= 0) return 0;

  // Low dynamic pressure: the surfaces are running out of air to work with.
  //
  // The band is narrow and sits low on purpose. `dynamicPressureRatio` is
  // referenced to five times the stall speed, so 0.03–0.18 is roughly 65–150 kt:
  // the nozzles dominate only genuinely below flying speed and have handed the
  // axis back well before rotation. A wider band put 72% of the pitch axis on
  // the nozzles during the takeoff roll, which both starved the stabilators at
  // the one moment they have real work to do and made rotation depend on
  // throttle setting.
  const slow = 1 - THREE.MathUtils.smoothstep(flow.dynamicPressureRatio, 0.03, 0.18);
  // Separated flow: the tails are in the wake of a stalled wing.
  const separated = THREE.MathUtils.smoothstep(
    Math.abs(flow.alpha),
    airframe.stallAlpha * 0.85,
    airframe.stallAlpha + 0.3
  );

  // Never the whole axis. Leaving a share on the surfaces keeps the aircraft
  // controllable with the throttle closed, which a purely vectored pitch axis
  // would not be — and an engine failure that removes all pitch control is a
  // worse simulation than one that removes some.
  return Math.min(0.72, Math.max(slow, separated) * 0.8);
}

/**
 * Effectiveness of each surface group as the flow separates.
 *
 * Previously one shared `wingAttachment` number stood in for all of these, which
 * forced the flaperons and the rudders to lose authority at the same rate as
 * each other despite sitting in completely different flow. They do not: the
 * flaperons are on the stalled wing and go first, the stabilators are partly in
 * its wake and go next, and the canted rudders keep working longest because they
 * are out of the wing's separation and still see clean air in sideslip. That
 * ordering is what makes high-alpha yaw control available when roll control is
 * not, which is the single most important thing about post-stall handling.
 */
export interface SurfaceEffectiveness {
  flaperon: number;
  stabilator: number;
  rudder: number;
}

export function surfaceEffectiveness(
  alpha: number,
  airframe: AirframeModel
): SurfaceEffectiveness {
  const magnitude = Math.abs(alpha);
  const fade = (start: number, end: number, floor: number): number => {
    const lost = THREE.MathUtils.smoothstep(magnitude, start, end);
    return THREE.MathUtils.lerp(1, floor, lost);
  };
  return {
    // On the separated wing: goes first, and goes furthest.
    flaperon: fade(airframe.stallAlpha * 0.9, airframe.stallAlpha + 0.22, 0.18),
    // Partly in the wing's wake, but a big all-moving surface with its own flow.
    stabilator: fade(airframe.stallAlpha, airframe.stallAlpha + 0.34, 0.44),
    // Canted, outboard, and still in clean air in sideslip.
    rudder: fade(airframe.stallAlpha * 1.1, airframe.stallAlpha + 0.5, 0.6)
  };
}

/**
 * Turn axis demands into individual surface commands.
 *
 * Sign convention, stated once because getting it wrong is silent: positive
 * `pitch` is nose-up, positive `roll` is right-wing-down, positive `yaw` is
 * nose-right. A positive stabilator value is the deflection that pitches the
 * nose up; roll is produced by the *difference* between left and right, with the
 * right-hand surface taking the negative share so that positive roll drops the
 * right wing.
 */
export function allocate(
  demand: ControlDemand,
  flow: AllocationFlow,
  airframe: AirframeModel,
  out: EffectorState
): EffectorState {
  const effectiveness = surfaceEffectiveness(flow.alpha, airframe);
  const vectorShare = thrustVectorShare(flow, airframe);

  // ── Pitch ────────────────────────────────────────────────────────────────
  // The nozzles *supplement* the surfaces; they do not divide a fixed pie with
  // them. This matters more than it sounds. Splitting the demand meant that at
  // 68° alpha the stabilators received 28% of a pull while also being 60%
  // ineffective — the two reductions compounded, pitch authority collapsed to a
  // tenth of the commanded value, and the aircraft simply could not be driven to
  // Cobra alpha at all. But a pilot hauling the stick fully aft deflects the
  // tails fully aft whatever the engines are doing.
  //
  // So the surfaces always get the full demand and are weakened only by their
  // own effectiveness, while the nozzles add a share on top that grows as the
  // air stops working. At high speed that share is nil and nothing changes; deep
  // post-stall the nozzles are carrying most of the moment, which is precisely
  // why a thrust-vectoring fighter can still point its nose at 90 kt.
  //
  // Within the aerodynamic share, the flaperons' contribution is handed to the
  // stabilators as the wing separates rather than being lost.
  const aeroPitch = demand.pitch;
  const pitchStab = PITCH_STAB_SHARE + PITCH_FLAP_SHARE * (1 - effectiveness.flaperon);
  const pitchFlap = PITCH_FLAP_SHARE * effectiveness.flaperon;

  // ── Roll ─────────────────────────────────────────────────────────────────
  // Differential flaperons do most of it while the wing is attached, and the
  // differential stabilators take over as it separates because they are the
  // surfaces still in usable flow. Scheduling the split on effectiveness rather
  // than fixing the ratio is what produces the correct high-alpha behaviour of
  // an aircraft that rolls increasingly with its tails.
  const rollFlap = ROLL_FLAP_SHARE * effectiveness.flaperon;
  const rollStab = (ROLL_STAB_SHARE + ROLL_FLAP_SHARE * (1 - effectiveness.flaperon))
    * effectiveness.stabilator;

  const stabilator = aeroPitch * pitchStab * effectiveness.stabilator;
  const flaperon = aeroPitch * pitchFlap;
  const rollFromStabilator = demand.roll * rollStab;
  const rollFromFlaperon = demand.roll * rollFlap;
  const yaw = demand.yaw * effectiveness.rudder;

  out.stabilatorLeft = clampUnit(stabilator + rollFromStabilator);
  out.stabilatorRight = clampUnit(stabilator - rollFromStabilator);
  out.flaperonLeft = clampUnit(flaperon + rollFromFlaperon);
  out.flaperonRight = clampUnit(flaperon - rollFromFlaperon);
  // Both rudders move together for yaw. They are canted, so they also produce a
  // small rolling moment, which the aerodynamic model accounts for through
  // `cnAileron`/`clBeta` rather than the allocator pretending otherwise.
  out.rudderLeft = clampUnit(yaw);
  out.rudderRight = clampUnit(yaw);
  out.nozzlePitch = clampUnit(demand.pitch * vectorShare);

  return out;
}

/**
 * Nominal shares of each axis, at attached flow.
 *
 * Each axis's shares sum to one, and `deflectionFromEffectors` recombines them
 * with unit weights. That is the property that matters: allocating a full demand
 * and then reading it back gives full deflection, so inserting the allocator
 * into the control path does not quietly cost the aircraft authority it used to
 * have. Any loss below one is then a *deliberate* one — a stalled surface, or a
 * saturated one.
 */
const PITCH_STAB_SHARE = 0.82;
const PITCH_FLAP_SHARE = 0.18;
const ROLL_FLAP_SHARE = 0.65;
const ROLL_STAB_SHARE = 0.35;

/**
 * Collapse the surfaces back into the three coefficients the aero model uses.
 *
 * The aerodynamics are written against `elevator`, `aileron` and `rudder`
 * derivatives, and rewriting the whole coefficient set per-surface would be a
 * much larger change for no gain in fidelity — the derivatives are lumped
 * quantities either way. What matters is that these numbers are now *derived
 * from where the surfaces actually are*, after rate limiting, rather than being
 * the control law's instantaneous wish. Saturate a stabilator against its stop
 * with a roll command and the pitch authority genuinely drops, because there is
 * no travel left.
 */
export function deflectionFromEffectors(effectors: EffectorState): {
  elevator: number;
  aileron: number;
  rudder: number;
} {
  const stabilatorMean = (effectors.stabilatorLeft + effectors.stabilatorRight) / 2;
  const flaperonMean = (effectors.flaperonLeft + effectors.flaperonRight) / 2;
  const stabilatorDiff = (effectors.stabilatorLeft - effectors.stabilatorRight) / 2;
  const flaperonDiff = (effectors.flaperonLeft - effectors.flaperonRight) / 2;

  // Unit weights, because the allocator's shares already sum to one. The
  // allocator decides *who* moves; it does not get to scale the aircraft's
  // control power on the way through.
  return {
    elevator: clampUnit(stabilatorMean + flaperonMean),
    aileron: clampUnit(flaperonDiff + stabilatorDiff),
    rudder: clampUnit((effectors.rudderLeft + effectors.rudderRight) / 2)
  };
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < -1 ? -1 : value > 1 ? 1 : value;
}
