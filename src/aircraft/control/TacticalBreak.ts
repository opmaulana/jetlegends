import * as THREE from "three";
import type { AirframeModel } from "../AeroModel";
import {
  LIFT_USED,
  availableLoadFactor,
  levelTurnBank,
  type TurnDirectorCommand,
  type TurnDirectorSense
} from "./TurnDirector";

/**
 * B: "fly this aggressively, and manage my energy while you do it."
 *
 * ## What the Break is, and what it is not
 *
 * The Tactical Break is *protected fighter avionics turned up*. It is not Direct
 * Law and it is not a manoeuvre script. Alpha protection, g protection and the
 * departure recovery all remain in place underneath it; what changes is how much
 * of the airframe's capability the flight control system is willing to spend to
 * do what the pilot just asked for, and whether it is prepared to trade altitude
 * and energy to do it faster.
 *
 * Held on its own in the air, B is simply a speed brake. Held *with* a manoeuvre
 * demand — a turn, a pull, a push — it becomes the modifier that turns an
 * ordinary turn into a break turn.
 *
 * Held with Shift, none of this runs at all. Shift + B is Direct Law and a
 * manual boardful of speed brake, with no protection and no scheduling, and the
 * result is whatever the aeroplane does about it.
 *
 * ## Why there is no list of break manoeuvres
 *
 * `B + D` is not "the right break turn". It is *a stronger turn demand plus
 * energy management*, evaluated against the state the aircraft is in — so the
 * same two keys produce a 7 g slice at 480 kt, a labouring 2 g nibble at 130 kt,
 * and at 45° alpha almost nothing at all, because at 45° alpha the wing is not
 * where turn rate comes from. `B + D + Up` is that plus the pilot's own pull;
 * `B + D + Q` is that plus opposite rudder. Nothing is enumerated, so nothing
 * has to be.
 *
 * ## The energy manager
 *
 * The naive speed brake is `airbrake = 1 while B is held`, and it is actively
 * harmful: it dumps energy the pilot needs, keeps dumping it after the turn has
 * slowed to the point where every remaining knot is turn rate, and leaves the
 * aircraft at the bottom of the envelope with no way back. What a real pilot
 * does is dump the *excess* — the energy above what the airframe can convert
 * into turn — and then stop.
 *
 * That has a clean physical statement. The wing can make `n_available = q̄·S·
 * CL_max/(m·g)` and the airframe is limited to `n_structural`; when the first
 * exceeds the second, the aircraft is carrying speed it cannot use, and that
 * surplus is exactly what the brake should be spending. As speed bleeds toward
 * the corner the surplus vanishes and so does the brake command. It never
 * reaches the low-speed end deployed, because by then the schedule has already
 * retracted it.
 */

/** Additional state the Break needs beyond what the turn director reads. */
export interface BreakSense extends TurnDirectorSense {
  /** Vertical speed, m/s. */
  verticalSpeed: number;
  /** Height above terrain, m. Infinity when it is not known. */
  altitudeAGL: number;
  /** Flight Mach number. */
  mach: number;
}

/** What the pilot is asking for while B is held. */
export interface BreakDemand {
  /** True while B is held. */
  held: boolean;
  /** -1..1 shaped A/D turn demand. */
  turn: number;
  /** -1..1 shaped pitch demand. */
  pitch: number;
  /** -1..1 shaped roll demand — a manual break is still a break. */
  roll: number;
  /**
   * -1..1 shaped rudder demand.
   *
   * Read by the energy manager only. Rudder is manoeuvring, so the boards get
   * scheduled rather than pinned out — but it never makes the manoeuvre a
   * Break, because a break turn is a turn and a bootful of rudder is a slip.
   */
  yaw: number;
}

export interface BreakOutput {
  /**
   * 0..1 how much Break the pilot is actually asking for.
   *
   * B alone is zero: a speed-brake request is not a break. This rises only with
   * a manoeuvre demand alongside it, which is what keeps "I pressed B" and "the
   * aircraft is breaking" separate concepts — the camera and the detector both
   * depend on that separation.
   */
  demand: number;
  /** Extra bank the level-turn ceiling is lifted by, radians. */
  bankBoost: number;
  /** Extra load factor above the level-turn compensation, g. */
  extraLoad: number;
  /** 0..1 speed-brake command the energy manager has scheduled. */
  speedBrake: number;
  /**
   * Ceiling the energy manager is putting on the throttle, 0..1.
   *
   * ## Why the boards are not enough on their own
   *
   * A speed brake is a drag device, and drag only wins if the engine lets it.
   * On this airframe the boards are worth about 207 kN at 280 m/s while reheat
   * is worth 302 kN — so with the burner lit, deploying them fully leaves the
   * aircraft *accelerating*, and at military power it sheds 19 m/s in twelve
   * seconds instead of a hundred. Since reheat latches on a single key press, a
   * player who lit it once on the runway then finds that B does visibly nothing
   * for the rest of the flight.
   *
   * That is arithmetic, not a bug — but it makes a nonsense of what B is for.
   * "Manage my energy" cannot mean "add drag while holding full power"; a pilot
   * asked to lose speed closes the throttle *and* opens the boards, and the two
   * are one decision, not two.
   *
   * So the energy manager owns both, and owns them together: the ceiling falls
   * as the boards go out and returns as they come back in, which means the
   * moment the schedule decides the aircraft is down to useful manoeuvring
   * energy, the engine is handed straight back to the pilot. It is a *ceiling*
   * rather than a command — it can only ever take power away, never add it — and
   * it does not exist at all under Direct Law, where Shift + B is the pilot's
   * own manual dump and the consequences are theirs.
   */
  throttleLimit: number;
  /** True while the manager is holding the burner out for the same reason. */
  suppressAfterburner: boolean;
  /** 0..1 surplus energy the aircraft is currently carrying. */
  energySurplus: number;
}

/**
 * How far past the level-turn ceiling a break is allowed to bank, radians (~7°).
 *
 * Small, because bank past about 80° buys almost no additional turn rate — the
 * horizontal component of lift is already nearly all of it — and buys a great
 * deal of descent. The turn rate a break gains comes from `extraLoad`, not from
 * standing the aircraft further on its wing.
 */
const BREAK_BANK_BOOST = 0.12;

/**
 * Absolute ceiling on the bank a Break will command, radians (~86°).
 *
 * Short of the vertical, deliberately. See `tacticalBreak`.
 */
const MAX_BREAK_BANK = 1.5;

/**
 * Peak additional load factor a full break demand asks for, g.
 *
 * On top of whatever the level turn already needs, and still subject to the
 * law's own g and alpha protections — so what actually arrives at the airframe
 * is the smaller of what was asked for and what the aeroplane will allow. At
 * high speed that is a genuine 7–8 g slice; near the stall the protections eat
 * nearly all of it, which is correct.
 */
const BREAK_LOAD = 3.2;

/**
 * Peak additional *negative* load factor a full nose-down break asks for, g.
 *
 * Much smaller than the positive figure, and not out of caution: a fighter's
 * negative-g limit really is about a third of its positive one, the pilot is
 * sitting in the wrong direction for it, and the wing is far less efficient
 * upside down. A bunt is a fast way to change the flight path, not a way to
 * generate turn rate.
 *
 * Raised from 1.4 so the demand reaches the law's negative-g limit rather than
 * stopping short of it. Be clear about what that does and does not buy: in
 * Assisted the limit (−2.6 g) binds first and a full push is already close to
 * it, so `B + ↓` bends the flight path only a little harder than ↓ alone. The
 * combination's real effect there is *energy* — the boards take a great deal of
 * speed out of the bunt — and that is correct rather than a shortfall. Realistic
 * has more negative envelope to spend, and spends it.
 */
const BREAK_PUSH_LOAD = 2.4;

/**
 * Terrain floor below which the vertical component of a break is given back.
 *
 * A break trades altitude for turn rate. Two hundred feet above the desert that
 * trade has no altitude left to make, so the extra load is faded out with
 * terrain proximity. This is envelope protection, not camera work, and it is one
 * of the reasons the Break is not Direct Law.
 */
const BREAK_FLOOR_AGL = 250;

/**
 * How far the throttle ceiling closes at full scheduled brake, 0..1.
 *
 * Short of idle on purpose. Cutting the engine entirely turns every speed-brake
 * request into a spool-up delay the pilot has to pay for afterwards — and on a
 * turbofan that delay is seconds, which in a break turn is the difference
 * between coming out with energy and coming out without any. Leaving a fraction
 * of military power in keeps the engine spinning and the recovery immediate.
 */
const THROTTLE_CUT = 0.85;

/**
 * Schedule the speed brake.
 *
 * Exported on its own because it is the part worth testing directly: it is a
 * pure function of the aircraft's energy state and the demand, and it is the
 * piece that has to be right for the Break to feel like energy management rather
 * than a drag switch.
 *
 * @param managedAuthority 1 while the protected avionics own the aircraft, 0
 *   while Direct Law does — where B is a manual full-boards energy dump and
 *   nothing schedules anything. Everything between is the Shift crossfade, and
 *   it has to be continuous: a threshold here puts a step in the drag and the
 *   thrust halfway through a manoeuvre.
 */
export function speedBrakeSchedule(
  demand: BreakDemand,
  sense: BreakSense,
  airframe: AirframeModel,
  structuralLimit: number,
  managedAuthority: number
): { speedBrake: number; energySurplus: number } {
  const managed = THREE.MathUtils.clamp(
    Number.isFinite(managedAuthority) ? managedAuthority : 0,
    0,
    1
  );
  if (!demand.held || sense.onGround) return { speedBrake: 0, energySurplus: 0 };

  const available = availableLoadFactor(sense.dynamicPressure, airframe);
  const limit = Math.max(1, structuralLimit);
  // How much of the aircraft's speed is surplus to what it can turn with. One
  // means "at the corner"; above one means every extra knot is drag it is
  // carrying rather than turn rate it can use.
  const energySurplus = THREE.MathUtils.clamp(
    THREE.MathUtils.smoothstep(available / limit, 1.0, 2.2),
    0,
    1
  );

  // Manual dump: Shift + B, or B with no manoeuvre demand at all. Both mean the
  // pilot asked for the boards and neither is the avionics' business to second
  // guess.
  //
  // The rudder counts. It does not make this a *Break* — that is decided
  // separately, from the lateral and vertical demands, and a bootful of rudder
  // is not a break turn. But it is unmistakably the pilot manoeuvring, and
  // leaving it out had a real cost at exactly the wrong moment: `B + E` at
  // 120 m/s held the boards fully out while the pilot was trying to point the
  // nose in yaw, dumping the last of the energy that high-alpha control depends
  // on. `B + D` in the same state correctly retracted to almost nothing. The
  // schedule should not care which control the manoeuvre is being flown with.
  const manoeuvring = Math.max(
    Math.abs(demand.turn),
    Math.abs(demand.pitch),
    Math.abs(demand.roll),
    Math.abs(demand.yaw)
  );
  if (managed <= 0 || manoeuvring < 0.08) {
    return { speedBrake: 1, energySurplus };
  }

  // ── The managed schedule ─────────────────────────────────────────────────
  // Deploy in proportion to the surplus, and take it away again as the aircraft
  // arrives at the energy it wants. Everything below only ever *reduces* it.
  let brake = energySurplus;

  // Deep alpha: the brake sits in disturbed flow, adds drag the aircraft can no
  // longer afford, and costs what little controllability is left. Retract it.
  brake *= 1 - THREE.MathUtils.smoothstep(
    Math.abs(sense.alpha),
    airframe.stallAlpha * 0.85,
    airframe.stallAlpha * 1.15
  );

  // Genuinely slow: whatever the surplus calculation says, an aircraft below
  // manoeuvring speed needs every knot it has.
  brake *= THREE.MathUtils.smoothstep(
    sense.airspeed,
    airframe.stallSpeed * 1.25,
    airframe.stallSpeed * 1.9
  );

  // Climbing hard: a vertical break is spending kinetic energy on height, which
  // is the one form of energy dumping that can be given back later. Adding drag
  // to it just wastes it.
  const climbing = THREE.MathUtils.smoothstep(sense.verticalSpeed, 40, 160);
  brake *= 1 - 0.7 * climbing;

  // Crossfade between the manual dump and the schedule rather than choosing
  // one. At `managed` = 1 this is the schedule exactly; at 0 it is full boards.
  return {
    speedBrake: THREE.MathUtils.clamp(THREE.MathUtils.lerp(1, brake, managed), 0, 1),
    energySurplus
  };
}

/**
 * Work out what the Break is asking of the aircraft this frame.
 *
 * Mutates and returns `out`, and additionally raises the turn director's
 * command in place — the Break is a modifier on the ordinary turn, not a second
 * steering system running beside it.
 */
export function tacticalBreak(
  demand: BreakDemand,
  sense: BreakSense,
  airframe: AirframeModel,
  structuralLimit: number,
  managedAuthority: number,
  turn: TurnDirectorCommand,
  out: BreakOutput
): BreakOutput {
  const managed = THREE.MathUtils.clamp(
    Number.isFinite(managedAuthority) ? managedAuthority : 0,
    0,
    1
  );
  const schedule = speedBrakeSchedule(demand, sense, airframe, structuralLimit, managed);
  out.speedBrake = schedule.speedBrake;
  out.energySurplus = schedule.energySurplus;

  // ── Throttle and boards are one energy command ───────────────────────────
  // Tied to the *scheduled brake* rather than to the key, so everything the
  // schedule already knows carries straight over: at high energy the boards are
  // out and the engine is back, and as the aircraft arrives at useful
  // manoeuvring energy — or gets slow, or gets deep into alpha — the schedule
  // retracts the boards and the throttle ceiling lifts with them. The pilot
  // therefore never has to notice this happened; they just find the aeroplane
  // has its power back at the moment they need it.
  //
  // Only ever a ceiling, and only ever airborne. On the ground B is the wheel
  // brakes and the throttle is entirely the pilot's business.
  out.throttleLimit = demand.held && !sense.onGround
    ? 1 - THROTTLE_CUT * schedule.speedBrake * managed
    : 1;
  // Reheat is a latch, so it survives everything unless something explicitly
  // stands it down. A speed-brake request with the burner still lit is not a
  // speed-brake request.
  out.suppressAfterburner = out.throttleLimit < 0.98;

  if (!demand.held || managed <= 0 || sense.onGround) {
    out.demand = 0;
    out.bankBoost = 0;
    out.extraLoad = 0;
    return out;
  }

  // The break demand is the manoeuvre the pilot is asking for while B is down.
  // A pure roll counts — "B + → + ↑" is a manually flown break — but only the
  // *pull* part of pitch does: B with the stick pushed forward is a bunt, which
  // wants its own negative-g handling rather than being read as turn demand.
  const lateral = Math.max(Math.abs(demand.turn), Math.abs(demand.roll));
  const vertical = Math.abs(demand.pitch);
  const strength = THREE.MathUtils.clamp(Math.max(lateral, vertical), 0, 1);
  if (strength < 0.08) {
    out.demand = 0;
    out.bankBoost = 0;
    out.extraLoad = 0;
    return out;
  }

  // ── How much of it the aircraft can actually spend ───────────────────────
  // High alpha: the wing is already at CL_max, so asking for more load is asking
  // for a departure rather than a turn. Terrain: a break trades altitude, and
  // near the ground there is none to trade.
  const alphaMargin = 1 - THREE.MathUtils.smoothstep(
    Math.abs(sense.alpha),
    airframe.stallAlpha * 0.82,
    airframe.stallAlpha * 1.1
  );
  const terrainMargin = Number.isFinite(sense.altitudeAGL)
    ? THREE.MathUtils.smoothstep(sense.altitudeAGL, BREAK_FLOOR_AGL * 0.4, BREAK_FLOOR_AGL * 2.4)
    : 1;
  // Nothing to pull with. Load factor is lift, lift is dynamic pressure, and at
  // the bottom of the envelope there is simply none of it to spend.
  const energyMargin = THREE.MathUtils.smoothstep(
    availableLoadFactor(sense.dynamicPressure, airframe),
    1.2,
    3.0
  );

  const authority = alphaMargin * terrainMargin * energyMargin * managed;
  out.demand = strength * authority;

  // A pull buys positive load. A push with no lateral demand is a nose-down
  // break — a bunt — and buys negative load instead; the sign has to survive all
  // the way to the pitch law, because a break that silently turned a push into
  // positive g would be flying the opposite manoeuvre to the one asked for. Once
  // there *is* a lateral demand the turn owns the pitch axis and the push is
  // simply the pilot easing the pull, which the ordinary stick already covers.
  const pulling = Math.max(0, demand.pitch);
  const pushing = lateral < 0.08 ? Math.max(0, -demand.pitch) : 0;
  const loadShare = Math.max(lateral, pulling);
  out.extraLoad = pushing > 0
    ? -BREAK_PUSH_LOAD * pushing * authority
    : BREAK_LOAD * loadShare * authority;
  out.bankBoost = BREAK_BANK_BOOST * lateral * authority;

  // Raise the turn director's own command. Bank first — a break stands the
  // aircraft further on its wing before it pulls — then the extra load, which is
  // what actually tightens the turn beyond what a level one would be.
  if (turn.intensity > 0) {
    // ── B unlocks the performance envelope ─────────────────────────────────
    // Ordinary A/D is deliberately held to a navigation-grade load — see
    // `LawGains.steeringLoad` — so the bank the director asked for is well
    // short of what the aeroplane can do. B is the pilot saying "spend the
    // aircraft", so the target is interpolated toward the bank the *real*
    // envelope supports: whatever the wing can make at this dynamic pressure,
    // or the structural limit, whichever runs out first.
    //
    // Interpolated by `out.demand`, which already carries every reason the
    // break might not be available — deep alpha, low energy, close to the
    // ground — so at the bottom of the envelope this changes nothing at all.
    const performanceBank = levelTurnBank(
      Math.min(
        availableLoadFactor(sense.dynamicPressure, airframe) * LIFT_USED,
        Math.max(1, structuralLimit)
      )
    );
    const magnitude = THREE.MathUtils.lerp(
      Math.abs(turn.bankTarget),
      Math.max(Math.abs(turn.bankTarget), performanceBank * lateral),
      out.demand
    );
    // Held short of the vertical. At 90° of bank the lift vector is entirely
    // horizontal and a level turn is not a thing that exists, so a break allowed
    // to reach it is a break that quietly becomes a descending spiral. The extra
    // turn rate a break buys comes from `extraLoad`, not from standing the
    // aircraft on its wingtip.
    const boosted = Math.min(magnitude + out.bankBoost, MAX_BREAK_BANK);
    turn.bankTarget = Math.sign(turn.bankTarget) * boosted;
    // Roll into a break faster than into a cruise turn. Still a rate on the
    // *reference*, so the aircraft's own roll capability continues to decide
    // how quickly it actually gets there.
    turn.rollRate *= 1 + 0.85 * out.demand;
    turn.coordination = Math.min(1, turn.coordination + 0.25 * out.demand);
  }
  turn.extraLoad = out.extraLoad;

  return out;
}

export function createBreakOutput(): BreakOutput {
  return {
    demand: 0,
    bankBoost: 0,
    extraLoad: 0,
    speedBrake: 0,
    throttleLimit: 1,
    suppressAfterburner: false,
    energySurplus: 0
  };
}
