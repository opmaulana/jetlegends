import * as THREE from "three";
import type { AirframeModel } from "../AeroModel";

/**
 * A/D: "turn the fighter this way."
 *
 * ## The problem this solves
 *
 * Every other control in the aircraft is an *axis*. The arrows are pitch and
 * roll, Q/E are the rudder, and each one commands exactly one thing about the
 * airframe. That is correct, and it is also the reason turning was the hardest
 * thing in the game to do by accident: a fighter turns by rolling its lift
 * vector and then *pulling*, and a player who only rolls gets an aeroplane flying
 * straight ahead on its side. They can see the bank. The nose never comes round.
 * "I see the aircraft bank but it doesn't feel like the nose is actually
 * steering" is not a tuning complaint; it is the correct description of what a
 * roll input on its own does.
 *
 * So A/D is not an axis. It states an outcome — a coordinated turn in a
 * direction — and this works out what the aeroplane would have to do to achieve
 * it. That is what a pilot means when they say "break right", and it is what
 * every fighter's flight control system is for.
 *
 * ## What it is emphatically not
 *
 * It does not rotate anything. It produces a *bank target*, a *load factor* and
 * a *coordination weight*, all of which are handed to the ordinary fly-by-wire
 * loops that the pilot's own stick feeds. Those loops move real surfaces, at
 * real hinge rates, which make real moments against real inertia. Everything the
 * aircraft actually does is still the 6DOF integration's answer, and if the
 * airframe cannot deliver what was asked for — too slow, too high an alpha, wing
 * already separated — then it simply does not deliver it.
 *
 * That is the whole design: **the director requests a manoeuvre, it does not
 * guarantee an outcome.**
 *
 * ## Why the bank target comes from the load factor and not the other way round
 *
 * The naive implementation picks a bank angle per stick position — 45° at half,
 * 70° at full — and it is wrong at both ends of the envelope. At 120 kt the wing
 * cannot make the 2.9 g that holds 70° of bank, so the aircraft banks, mushes,
 * and descends out of the turn it was told to fly. At Mach 1.4 the same 70°
 * leaves most of the airframe's turning capability unused.
 *
 * The physical relation is the other way round. A level turn at load factor *n*
 * requires bank φ where cos φ = 1/n, and the *n* available is set by how much
 * lift the wing can make right now:
 *
 * ```
 *   n_available = q̄·S·CL_max / (m·g)
 * ```
 *
 * So the director asks how much g the aeroplane has, decides how much of it to
 * use, and derives the bank from that. Every state dependence the design calls
 * for then falls out for free rather than being a special case:
 *
 *  - **Low speed** — q̄ is small, `n_available` is barely above 1, the commanded
 *    bank is shallow, and the turn is gentle because that is all there is.
 *  - **Mid speed** — `n_available` reaches the structural limit; a full-stick
 *    turn is a hard, sustained fighter turn near the corner.
 *  - **High speed** — `n_available` is enormous, so the *structural* limit binds
 *    instead and the bank saturates around 78°. A small surface deflection is
 *    all it takes, which is exactly right.
 *  - **High alpha** — the wing is already at CL_max and conventional lift-vector
 *    turning stops being the dominant mechanism, so the demand is faded out and
 *    the aircraft is handed back to the pilot's own axes.
 */

/** What the director needs to know about the aircraft right now. */
export interface TurnDirectorSense {
  /** True airspeed, m/s. */
  airspeed: number;
  /** Dynamic pressure, Pa — the quantity that actually sets available lift. */
  dynamicPressure: number;
  /** Angle of attack, radians. */
  alpha: number;
  /** Sideslip, radians. */
  beta: number;
  /** Bank angle, radians, positive right-wing-down. */
  bank: number;
  /** Nose elevation above the horizon, radians. */
  pitchAttitude: number;
  /** Load factor, g. */
  loadFactor: number;
  /** True while any wheel is on the ground. */
  onGround: boolean;
}

/** What the director asks the ordinary control loops for. */
export interface TurnDirectorCommand {
  /** Bank angle the director wants, radians, signed. */
  bankTarget: number;
  /** Ceiling on the roll rate used to get there, rad/s. */
  rollRate: number;
  /**
   * Load factor *in addition to* the level-turn compensation, g.
   *
   * Zero for an ordinary A/D turn: holding the commanded bank already produces
   * the g, because the pitch law compensates 1/cos φ to hold the flight path.
   * Positive only when something wants a turn tighter than level — the Tactical
   * Break, which trades altitude and energy for turn rate.
   */
  extraLoad: number;
  /** 0..1 how much of the aircraft the director is currently asking for. */
  intensity: number;
  /** Turn-coordination weight, 0..1+, handed to the yaw damper. */
  coordination: number;
}

/**
 * Share of the available lift a full-stick turn uses.
 *
 * Short of everything on purpose. Flying at exactly CL_max is flying on the edge
 * of the stall, where a gust or a twitch of back-stick departs the aircraft — and
 * A/D is the control a first-time player reaches for. The reserve is what makes
 * it a hard turn rather than a hard turn that occasionally spins.
 */
export const LIFT_USED = 0.82;

/**
 * Absolute ceiling on the commanded bank, radians (~84°).
 *
 * Not a performance limit — the load factor is. This exists only so that
 * `acos(1/n)` cannot approach 90° as the available g grows without bound at the
 * top of the envelope, where a vanishing `cos φ` would ask the pitch law for an
 * arbitrarily large load. At 84° the level-turn load is about 9.6 g, which is
 * already past every structural limit in the catalogue, so in practice the g
 * limit always binds first and this is never reached.
 */
const MAX_LEVEL_BANK = 1.466;

/** Below this the stick counts as centred and the director stands down. */
const TURN_DEADBAND = 0.05;

/**
 * Maximum lift coefficient the wing can reach, including its vortex term.
 *
 * Recomputed rather than stored because it is three trigonometric calls and the
 * airframe table has no business carrying a derived quantity that the lift curve
 * already defines.
 */
export function maxLiftCoefficient(airframe: AirframeModel): number {
  const stall = airframe.stallAlpha;
  return (
    airframe.cl0
    + airframe.clAlpha * stall
    + airframe.vortexLift * Math.sin(stall) * Math.abs(Math.sin(stall)) * Math.cos(stall)
  );
}

/**
 * Load factor the wing could make right now, before any structural limit.
 *
 * This is the single number the whole director turns on. It is the physics of
 * the aeroplane at this instant, not a tuning constant, which is why the same
 * stick position means something different at every point in the envelope.
 */
export function availableLoadFactor(
  dynamicPressure: number,
  airframe: AirframeModel
): number {
  const weight = airframe.mass * 9.81;
  if (!(weight > 0)) return 1;
  const lift = Math.max(0, dynamicPressure) * airframe.wingArea * maxLiftCoefficient(airframe);
  return Math.max(0, lift / weight);
}

/**
 * The bank a level turn at load factor `n` requires, radians.
 *
 * `cos φ = 1/n`, held short of the vertical so a vanishing `cos φ` cannot ask
 * the pitch law for an arbitrarily large load. Shared with the Tactical Break,
 * which uses it to work out what the *performance* envelope would allow.
 */
export function levelTurnBank(loadFactor: number): number {
  return Math.min(
    MAX_LEVEL_BANK,
    Math.acos(THREE.MathUtils.clamp(1 / Math.max(1, loadFactor), 0, 1))
  );
}

/**
 * Translate steering intent into something the flight control laws can fly.
 *
 * ## What full stick actually asks for
 *
 * A *turn rate*, not a bank angle. That distinction is the whole difference
 * between a steering control and a manoeuvring one, and getting it wrong is
 * visible in flight.
 *
 * Asking for a bank angle makes the turn rate fall as `g·tan φ / V` with speed:
 * the same key that swings the nose round at 250 m/s barely bends the flight
 * path at 450 m/s, and — measured on *track* rather than on nose heading — a
 * bootful of rudder out-curves it, which teaches the player to fly the
 * aeroplane sideways. Asking for a rate instead means the director banks
 * further as the aircraft speeds up, exactly as a pilot would, and the control
 * means the same thing everywhere in the envelope.
 *
 * The load-factor derivation is still what bounds it. `rateBank` is what the
 * pilot asked for; `levelTurnBank(usable)` is what the wing and the law's own
 * steering ceiling will allow, and the smaller wins. So at the bottom of the
 * envelope the requested rate is simply not available and the turn is gentle,
 * which is correct and needs no special case.
 *
 * @param command -1 (left) .. 1 (right), the shaped A/D demand.
 * @param maxTurnRate Flight-path turn rate a full deflection requests, rad/s.
 * @param structuralLimit Ceiling on the load factor the director may spend, so
 *   Assisted steers and Realistic manoeuvres. B lifts it; see `TacticalBreak`.
 * @param out Reused between frames; the control path allocates nothing.
 */
export function turnDirector(
  command: number,
  sense: TurnDirectorSense,
  airframe: AirframeModel,
  maxTurnRate: number,
  structuralLimit: number,
  out: TurnDirectorCommand
): TurnDirectorCommand {
  const stick = THREE.MathUtils.clamp(Number.isFinite(command) ? command : 0, -1, 1);
  const magnitude = Math.abs(stick);

  // On the ground A/D means nothing: there is no lift vector to roll and the
  // aircraft steers on its nosewheel through the rudder. Standing down here
  // rather than producing a tiny bank keeps the takeoff roll the pilot's.
  if (magnitude <= TURN_DEADBAND || sense.onGround) {
    out.bankTarget = 0;
    out.rollRate = 0;
    out.extraLoad = 0;
    out.intensity = 0;
    out.coordination = 0;
    return out;
  }

  // ── How much turn is physically on offer ─────────────────────────────────
  const available = availableLoadFactor(sense.dynamicPressure, airframe);
  // Whichever runs out first: the wing, or the airframe's g limit.
  const usable = Math.min(available * LIFT_USED, Math.max(1, structuralLimit));

  // ── High alpha stands the director down ──────────────────────────────────
  // Past the stall the lift vector is no longer where the nose points and a
  // "coordinated turn" is not a thing the aircraft is doing any more. Rather
  // than command a bank the wing cannot support, the director fades out and
  // leaves the pilot's own axes — and, at those angles, the rudder and the
  // nozzles — in charge. This is a fade rather than a cutoff so there is no
  // frame on which the aircraft is being steered and the next on which it is not.
  const separated = THREE.MathUtils.smoothstep(
    Math.abs(sense.alpha),
    airframe.stallAlpha * 0.78,
    airframe.stallAlpha * 1.05
  );
  const authority = 1 - separated;

  // ── Bank from the requested turn rate, bounded by the load available ─────
  // A coordinated level turn at bank φ curves the flight path at g·tan φ / V,
  // so the bank that delivers a requested rate is `atan(ω·V/g)`. Half stick is
  // then genuinely half a turn rate, at any speed — which is what makes the
  // control mean one thing across the envelope.
  const intent = magnitude * authority;
  const speed = Math.max(40, sense.airspeed);
  const rateBank = Math.atan((intent * Math.max(0, maxTurnRate) * speed) / 9.81);
  // …and what the aeroplane will actually allow. `cos φ = 1/n`, interpolated
  // from wings-level so a light touch is a light turn even where the ceiling is
  // the thing that binds.
  const capBank = levelTurnBank(THREE.MathUtils.lerp(1, Math.max(1, usable), intent));
  const bankMagnitude = Math.min(rateBank, capBank);

  // ── Roll rate to get there ───────────────────────────────────────────────
  // Fast enough to feel like a fighter rolling into a turn, and scheduled on
  // how far there is to go so the capture settles rather than overshooting and
  // washing back. Not the aircraft's roll capability — that belongs to the roll
  // loop and to the aerodynamics; this is only how quickly the *reference*
  // moves.
  const error = Math.abs(bankMagnitude * Math.sign(stick) - sense.bank);
  const rollRate = THREE.MathUtils.clamp(1.1 + error * 2.2, 0.6, 3.2) * magnitude;

  out.bankTarget = Math.sign(stick) * bankMagnitude;
  out.rollRate = rollRate;
  out.extraLoad = 0;
  out.intensity = intent;
  // A commanded turn is a coordinated turn: hold the ball centred harder than
  // ordinary flight does, because the entire premise of A/D is that the nose
  // follows the turn rather than sliding out of it. The pilot's own rudder
  // still overrides this — see `FlyByWire.yawCommand`.
  out.coordination = magnitude * authority;
  return out;
}

/** A zeroed command, for construction and for the disengaged case. */
export function createTurnCommand(): TurnDirectorCommand {
  return { bankTarget: 0, rollRate: 0, extraLoad: 0, intensity: 0, coordination: 0 };
}
