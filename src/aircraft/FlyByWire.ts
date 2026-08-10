import * as THREE from "three";
import type { AirframeModel } from "./AeroModel";
import type { ControlDeflection } from "./Aerodynamics";
import { approach } from "../utils/smoothing";
import {
  DIRECT_SAS,
  NORMAL_SAS,
  StabilityAugmentation,
  blendAuthority,
  type SasAuthority,
  type SasOutput
} from "./control/StabilityAugmentation";
import {
  allocate,
  deflectionFromEffectors,
  thrustVectorShare,
  type ControlDemand
} from "./control/ControlAllocator";
import {
  createEffectorState,
  resetEffectors,
  stepEffectors,
  type EffectorState
} from "./control/EffectorDynamics";
import {
  DirectLawBlend,
  departureExtent,
  directManeuverLaw
} from "./control/DirectManeuverLaw";
import { dynamicPressureRatio } from "./control/ControlAuthority";
import {
  createTurnCommand,
  turnDirector,
  type TurnDirectorCommand
} from "./control/TurnDirector";
import {
  createBreakOutput,
  tacticalBreak,
  type BreakDemand,
  type BreakOutput,
  type BreakSense
} from "./control/TacticalBreak";

/**
 * The assist layer between the player's stick and the control surfaces.
 *
 * Underneath is a real airframe that will happily depart, spin and mush into
 * the ground if mishandled — which is the point. What changes between the three
 * control laws is not the aeroplane but what the stick *means*:
 *
 *  - **Assisted** — the default, and the one a first-time player meets. Roll
 *    commands a roll *rate* and the aircraft holds whatever bank it is left in;
 *    pitch commands a blended load-factor / pitch-rate demand; yaw coordinates
 *    itself; trim looks after itself; alpha and g are progressively protected;
 *    and a genuine departure gets a light recovery hand on the controls.
 *  - **Realistic** — the same loops with the gameplay assistance taken out:
 *    higher limits, weaker protections, no departure recovery, no auto-trim.
 *    Modern fly-by-wire, not a safety net.
 *  - **Direct** — surface deflection *is* stick position. Departures, spins and
 *    the Cobra are all available, and all your problem.
 *
 * One flight model, three interpretations of the stick. Nothing below changes
 * the aerodynamics, the mass or the thrust.
 *
 * ## Why roll is a rate command with a bank memory
 *
 * The obvious keyboard failure is a rate command with no memory: hold the key
 * for two seconds at 195°/s and the aircraft rolls through 390°, inverted and
 * still going. The obvious over-correction is an *angle* command, where the key
 * slews a bank reference — that cannot run away, but it also cannot roll, so
 * aerobatics disappear and the aircraft feels like it is on rails.
 *
 * What a pilot actually expects is both: the stick sets a roll rate, and
 * releasing it stops the roll *where it is*. So the reference tracks the
 * aircraft while the stick is deflected and freezes the moment it is released.
 * Bank at 35° and let go, and the aeroplane stays at 35° and keeps turning —
 * which is the single behaviour that makes turning comprehensible without
 * anyone explaining it.
 *
 * ## Why pitch is a C* law
 *
 * A pure load-factor command is meaningless at low speed, where the wing cannot
 * make the g being demanded, and a pure pitch-rate command is unpleasant at
 * high speed, where a modest rate is an enormous load. The classic answer is
 * C\* — a weighted blend of load factor and pitch rate whose crossover sits at a
 * chosen speed. Below it the pitch-rate term dominates and the stick behaves
 * like a rate command; above it the load-factor term dominates and the stick
 * behaves like a g command. The blend is continuous, so nothing switches.
 */

/** The three interpretations of the stick. One flight model underneath. */
export type ControlLawMode = "assisted" | "realistic" | "direct";

export interface FlyByWireInput {
  pitch: number;
  /** -1..1 pitch trim: a standing bias on the pitch demand. */
  pitchTrim: number;
  roll: number;
  /** -1..1 pure rudder pedal. Never a bank, pitch or heading command. */
  yaw: number;
  /**
   * -1..1 fighter-steering intent from A/D.
   *
   * Handed to `TurnDirector`, which converts it into a bank target and a load
   * factor that the ordinary roll and pitch loops below then fly. It composes
   * with the pilot's own axes rather than replacing them.
   */
  turn: number;
  /**
   * True while B is held: a speed-brake request, and — with a manoeuvre demand
   * alongside it — the Tactical Break modifier. See `TacticalBreak`.
   */
  breakDemand: boolean;
  /**
   * The law the player selected: Assisted or Realistic.
   *
   * `"direct"` remains accepted for the development/debug path that pins the
   * aircraft into the manoeuvre law permanently, but it is no longer reachable
   * from gameplay — Shift is the only way in. See `directDemand`.
   */
  law: ControlLawMode;
  /**
   * True while the pilot is *holding* the manoeuvre-law control.
   *
   * A held state, not a toggle. Direct Law is somewhere you go for a manoeuvre
   * and come back from, and making it a mode you can leave the aircraft parked
   * in is how you get a player wondering why their fighter will not fly straight.
   */
  directDemand: boolean;
  /**
   * Keep the aircraft inside its attitude envelope.
   *
   * On, the assisted law will not roll past its bank limit or pitch past its
   * attitude limit however long the key is held, and eases a steep bank back
   * to the hold band when the stick is centred — which is what makes a held
   * key survivable for a first-time player. Off, both are only *resisted*, so
   * a deliberate full deflection still rolls the aircraft all the way round
   * and a sustained pull still flies a loop.
   */
  envelopeProtection: boolean;
}

export interface FlyByWireSense {
  alpha: number;
  /**
   * Rates in the *pilot's* sense, rad/s, converted at the call site.
   *
   * The engine's body frame reads the opposite way round on two axes (a
   * positive x rate pitches the nose down, a positive z rate lifts the right
   * wing). Closing a control loop against the raw values inverts the damping
   * term, which turns every correction into positive feedback — the aeroplane
   * then diverges in pitch and rolls off on its own.
   */
  pitchRate: number;
  rollRate: number;
  /** Yaw rate in the pilot's sense, positive nose-right, rad/s. */
  yawRate: number;
  /** Current load factor, g. */
  loadFactor: number;
  /** Bank angle, radians, positive right-wing-down. */
  bank: number;
  /** Nose elevation above the horizon, radians. */
  pitchAttitude: number;
  /** Sideslip angle, radians, positive with the relative wind from the right. */
  beta: number;
  airspeed: number;
  /** Flight Mach number — the authority schedule stiffens past the drag rise. */
  mach: number;
  /**
   * Dynamic pressure, Pa.
   *
   * The turn director and the energy manager both work from the load factor the
   * wing can actually make, and that is `q̄·S·CL_max/W`. Passing q̄ itself rather
   * than a normalised proxy is what lets them state the answer in g.
   */
  dynamicPressure: number;
  /** Vertical speed, m/s — the Break gives energy back while climbing. */
  verticalSpeed: number;
  /** Height above terrain, m. `Infinity` when it is not known. */
  altitudeAGL: number;
  /** True while any wheel is on the ground. */
  onGround: boolean;
  /** Landing configuration — softens the protections for the flare. */
  gearDown: boolean;
  /** Signed error from the runway heading captured at spawn/taxi, radians. */
  groundHeadingError: number;
}

/** Everything the development telemetry panel and the tests read back. */
export interface ControlTelemetry {
  law: ControlLawMode;
  /** rad/s the roll loop is being asked for, and what the airframe is doing. */
  rollRateCommand: number;
  rollRate: number;
  /** Bank the law is holding, and the measured bank, radians. */
  bankReference: number;
  bank: number;
  /** C* demand and the measured C*, both in g-equivalent units. */
  pitchDemand: number;
  cStar: number;
  loadFactor: number;
  pitchRate: number;
  alpha: number;
  beta: number;
  elevator: number;
  aileron: number;
  rudder: number;
  autoTrim: number;
  /** 0 = no authority removed, 1 = fully protected. */
  alphaProtection: number;
  gProtection: number;
  bankProtection: number;
  /** 0..1 how hard the departure-recovery layer is currently intervening. */
  departure: number;
  /**
   * Surface travel the stability augmentation is contributing, per axis.
   *
   * Separated from `elevator`/`aileron`/`rudder` — which are the totals actually
   * sent to the surfaces — because the whole point of splitting augmentation out
   * of the control law is being able to see how much of the aircraft's composure
   * is the computer's doing. On the F-22 in Normal Law this is not a rounding
   * error; it is what is holding the aeroplane up.
   */
  sasPitch: number;
  sasRoll: number;
  sasYaw: number;
  /** 0 = pure normal law, 1 = pure manoeuvre law. */
  directBlend: number;
  /** Where the surfaces actually are, after rate limiting. */
  effectors: Readonly<EffectorState>;
  /** Share of the pitch axis currently carried by the nozzles, 0..1. */
  thrustVectorShare: number;

  // ── Fighter steering and Tactical Break ───────────────────────────────────
  /** 0..1 how much of the aircraft the A/D turn director is asking for. */
  turnIntensity: number;
  /**
   * Flight-path turn rate A/D is requesting, rad/s, signed.
   *
   * The steering contract stated as a number: compare it with the measured
   * rotation of the velocity vector and the two should agree wherever the
   * aircraft has the energy to comply. Zero with the key released.
   */
  steeringDemand: number;
  /** Bank the turn director is commanding, radians. Zero when disengaged. */
  turnBankTarget: number;
  /** 0..1 measured Break demand — B *plus* a manoeuvre, not B on its own. */
  breakDemand: number;
  /** Speed-brake command the energy manager has scheduled, 0..1. */
  speedBrake: number;
  /** Ceiling the energy manager is putting on the throttle, 0..1. */
  throttleLimit: number;
  /** True while the energy manager is standing the burner down. */
  suppressAfterburner: boolean;
  /** 0..1 how much energy the aircraft is carrying above what it can turn with. */
  energySurplus: number;
  /** Load factor the directors are asking for above the level-turn hold, g. */
  commandedExtraLoad: number;
}

/**
 * Everything that differs between Assisted and Realistic.
 *
 * Direct law never reaches this table — it hands the surfaces straight over.
 */
interface LawGains {
  /** Peak commanded roll rate at full stick, rad/s. */
  maxRollRate: number;
  /** Bank the aircraft simply holds with the stick centred, radians. */
  bankHold: number;
  /**
   * Hard bank the law will not roll past, radians.
   *
   * `Infinity` means the law does not limit bank at all — it is still rate
   * commanded and still holds what it is left in, but a determined pilot can
   * roll the aircraft right round.
   */
  bankLimit: number;
  /** Pitch attitude beyond which nose-up authority starts fading, radians. */
  pitchLimitUp: number;
  /** Pitch attitude beyond which nose-down authority starts fading, radians. */
  pitchLimitDown: number;
  /** Load factor a full pull adds to the C* demand. */
  pullDemand: number;
  /** Load factor a full push subtracts. */
  pushDemand: number;
  /** Positive load-factor limit. */
  gLimit: number;
  /**
   * Flight-path turn rate a full A/D deflection asks for, rad/s.
   *
   * The primary statement of what the steering control *means*: hold D and the
   * trajectory bends right at this rate, at any speed the aircraft can support
   * it. `TurnDirector` works out the bank that delivers it.
   */
  steeringRate: number;
  /**
   * Load factor the A/D steering director is allowed to spend, g.
   *
   * A ceiling on `steeringRate`, not the thing that sets it. Separate from
   * `gLimit`, and much smaller, because steering and manoeuvring are different
   * requests: `gLimit` is what the airframe will survive, this is what the
   * *navigation* control is willing to ask for. With the two conflated, plain D
   * at cruise commanded 83° of bank and 6.6 g — a maximum-performance fighter
   * turn, from the one control a first-time player reaches for, out-turning
   * almost every manually flown technique.
   *
   * B lifts it back to the airframe's real capability; see `TacticalBreak`.
   */
  steeringLoad: number;
  /**
   * How much of the A/D channel survives into Direct Law, 0..1.
   *
   * Not zero, deliberately. A/D is an accessibility channel — binary keys are a
   * poor stand-in for an analogue stick — and a key that works in two laws and
   * dies silently in the third is a worse control scheme than one that is
   * merely less helpful. What Direct removes is the *protection* around it, not
   * the control itself: see `FlyByWire.directSteering`.
   */
  directSteering: number;
  /** Negative load-factor limit. */
  gLimitNegative: number;
  /** Alpha ceiling, as a fraction of the wing's stall angle. */
  alphaProtection: number;
  /** Turn-coordination strength, 0..1. */
  coordination: number;
  /** Auto-trim integrator gain; zero disables it. */
  autoTrimGain: number;
  /** Departure-recovery strength; zero disables it. */
  departureRecovery: number;
}

const ASSISTED: LawGains = {
  maxRollRate: 3.4,
  bankHold: 0.96,
  bankLimit: 1.24,
  pitchLimitUp: 1.16,
  pitchLimitDown: 0.96,
  pullDemand: 8,
  pushDemand: 3.2,
  gLimit: 8.5,
  // ~9°/s: a full circle in about forty seconds.
  //
  // For scale, an F-22 at its corner speed (~180 m/s) pulling 9 g turns at
  // about 28°/s — a 360 in thirteen seconds — and sustains perhaps 20°/s. So
  // this is deliberately about a third of the aeroplane: brisk enough that
  // holding D visibly reverses your direction, well short of what the airframe
  // will actually do.
  //
  // It has been raised twice. 4°/s took 96 seconds to come round and 7°/s took
  // 58, and both read as the control being broken rather than gentle — the turn
  // sustained perfectly well, it just never arrived. Bank was never the limit:
  // it already sat at 70°. Turn rate is `g·tan φ / V`, so at the 400 m/s this
  // aircraft accelerates to, even 70° of bank is only worth about 4°/s.
  steeringRate: 0.16,
  steeringLoad: 5,
  directSteering: 0.55,
  gLimitNegative: -2.6,
  alphaProtection: 0.9,
  coordination: 1,
  autoTrimGain: 0.14,
  departureRecovery: 1
};

const REALISTIC: LawGains = {
  maxRollRate: 4.2,
  bankHold: 1.3,
  // Modern fighter fly-by-wire limits roll *rate*, not bank angle. Realistic
  // therefore rolls all the way round on a held stick, and it is the pilot's
  // job to stop it.
  bankLimit: Infinity,
  pitchLimitUp: Infinity,
  pitchLimitDown: Infinity,
  pullDemand: 11,
  pushDemand: 4.5,
  gLimit: 9.5,
  // Realistic spends more of the aeroplane on the same key — ~17°/s, a full
  // circle in about twenty seconds, near what an F-22 genuinely sustains — and
  // charges for it in altitude, speed and alpha, because none of the assisted
  // law's flight-path help is standing behind it. B is still quicker than
  // either, and still the only thing that reaches the airframe's actual limit.
  steeringRate: 0.28,
  steeringLoad: 8,
  directSteering: 0.55,
  gLimitNegative: -3.4,
  alphaProtection: 1.06,
  coordination: 0.55,
  autoTrimGain: 0,
  departureRecovery: 0
};

export function gainsForLaw(law: ControlLawMode): LawGains {
  return law === "realistic" ? REALISTIC : ASSISTED;
}

/** Stick travel below which an axis counts as released. */
const STICK_DEADBAND = 0.04;
/** Bank error → commanded roll rate, per second. */
const BANK_TRACK_GAIN = 3.2;
/** Roll-rate error → aileron. */
const ROLL_RATE_GAIN = 0.5;
/** How fast a bank steeper than the hold band eases back to it, per second. */
const BANK_WASHOUT = 0.7;
/**
 * Roll deceleration the protection assumes it has available, rad/s².
 *
 * The bank limit is enforced as a braking curve — the fastest roll rate that
 * can still be stopped in the bank remaining — rather than as a fade over a
 * fixed band. A fixed band is the wrong shape: at 195°/s a 16° band is crossed
 * in a tenth of a second, so the commanded rate collapses almost as abruptly
 * as the hard stop it was meant to replace. `√(2·a·margin)` decelerates
 * smoothly from wherever the roll happens to be and reaches zero exactly at
 * the limit, at any rate and from any bank.
 */
const ROLL_BRAKE = 12;
/**
 * Fastest the *commanded* roll rate may change, rad/s².
 *
 * Not a limit on the aircraft — a limit on the signal. Chosen a little above the
 * roll acceleration the airframe can actually produce, so it smooths the
 * protection's braking curve without ever becoming the thing that decides how
 * quickly the aeroplane rolls.
 */
const ROLL_COMMAND_SLEW = 14;
/**
 * C* crossover speed, m/s.
 *
 * Below this the pitch-rate term dominates the blend, above it the load-factor
 * term does. 122 m/s (~237 kt) is the conventional value and sits sensibly
 * between this airframe's approach speed and its cruise.
 */
const CSTAR_CROSSOVER = 122;
const GRAVITY = 9.81;
/** C* error → elevator. */
const CSTAR_GAIN = 0.3;
/**
 * Pitch rate a full stick commands on the ground, for rotation, rad/s.
 *
 * A real rotation is a deliberate ~5–8°/s raise of the nose to the liftoff
 * attitude, not a snap. The previous 0.55 (~31°/s) drove the aircraft to 40°
 * alpha in a second: the mains never carried the roll, the wing stalled on the
 * runway, and the jet either rocketed vertically or thrashed. Held to a real
 * rate, the nose comes up, the attitude is captured (see GROUND_ROTATE_ATTITUDE)
 * and the aircraft flies off when it has the speed to.
 */
const GROUND_PITCH_RATE = 0.12;
/**
 * Nose-up attitude the ground rotation eases toward, radians (~11°).
 *
 * Past this the nose-up rate command is faded out, so back-stick on the runway
 * settles at a liftoff attitude and holds it instead of continuing to pitch the
 * aircraft over onto its tail.
 */
const GROUND_ROTATE_ATTITUDE = 0.19;
/**
 * Largest standing bias auto-trim may accumulate.
 *
 * Deliberately small. This exists to null the residual of a proportional loop
 * in steady flight, and nothing else; a trim authority large enough to fly the
 * aircraft is a trim authority that can quietly *become* the pilot's input.
 */
const AUTO_TRIM_LIMIT = 0.18;
/**
 * Speed-brake travel rate, in fractions of full extension per second.
 *
 * The boards on a fighter run out in a little under a second. Rate limiting them
 * matters for the same reason it matters for every other effector: B is a
 * digital key, and a step change in drag is a step change in deceleration that
 * no mechanism could produce.
 */
const SPEED_BRAKE_RATE = 1.3;
/**
 * Rate the turn director's bank reference is allowed to move, rad/s.
 *
 * A ceiling on the *reference*, not on the aeroplane: the roll loop underneath
 * still has to fly the reference with real ailerons, and how quickly it gets
 * there is the airframe's business. This exists so that stabbing A or D does
 * not put a step into the bank error and therefore into the aileron command.
 */
const TURN_REFERENCE_RATE = 2.6;
/**
 * Height above terrain below which the assisted attitude limits apply, m.
 *
 * Full strength on the deck and gone by four times this, so a beginner cannot
 * hold a key into the ground while a loop remains something the assisted law
 * will happily fly once there is room for one. See `pitchCommand`.
 */
const LOOP_FLOOR_AGL = 300;
/**
 * Bank the Direct steering channel aims for at full A/D, radians (~43°).
 *
 * A fixed angle, not one derived from the load factor available — that
 * derivation is the protected law's promise that the aircraft *can* deliver the
 * turn, and Direct makes no such promise. Slow, or deep in alpha, this simply
 * will not be achieved, and that is the point.
 *
 * Deliberately shallower than either protected law's steering, and paired with
 * a small pull, so that Shift + D always achieves *less* than D. Anything else
 * would make Shift a performance bonus attached to a key — which is exactly the
 * "Shift + D selects a manoeuvre" design this architecture exists to rule out.
 */
const DIRECT_STEER_BANK = 0.75;
/**
 * Share of full rudder that a full A/D deflection commands while taxiing.
 *
 * Short of the pedals on purpose. The nosewheel is geared down from the rudder
 * on a real aircraft, and a taxi turn should be a deliberate arc rather than a
 * pivot on the spot — the pedals remain there for the tight one.
 */
const TAXI_STEER_AUTHORITY = 0.65;

/** Augmentation stood down — at a standstill, where its loops mean nothing. */
const ZERO_SAS: Readonly<SasOutput> = { pitch: 0, roll: 0, yaw: 0 };
/** The Direct steering channel, disengaged. */
const ZERO_STEER = { roll: 0, pitch: 0 } as const;

/**
 * How much of the augmentation is switched in at a given airspeed.
 *
 * Zero while taxiing and full well before rotation speed. The surfaces have
 * almost no authority at the bottom of this range anyway, so the fade costs
 * nothing; what it buys is that the stabiliser is never closing loops on flow
 * angles measured in air that is barely moving past the aircraft.
 */
function airspeedFade(airspeed: number): number {
  return THREE.MathUtils.smoothstep(airspeed, 12, 45);
}

/** Scale every term of an authority profile by one common factor. */
function scaleAuthority(authority: SasAuthority, scale: number): SasAuthority {
  if (scale >= 1) return authority;
  return {
    pitchStability: authority.pitchStability * scale,
    pitchDamping: authority.pitchDamping * scale,
    rollDamping: authority.rollDamping * scale,
    yawDamping: authority.yawDamping * scale,
    betaDamping: authority.betaDamping * scale
  };
}

export class FlyByWire {
  /**
   * The bank the pilot has left the aircraft in, radians.
   *
   * Held between frames, which is what separates a deliberate bank from a
   * disturbance. Rudder, a gust and dihedral effect all move the *measured*
   * bank; only the roll axis moves this. The tracker then rejects the
   * difference — so a rudder input yaws the aeroplane without quietly undoing
   * the turn the pilot rolled into.
   */
  private bankReference = 0;
  /**
   * Seconds the roll stick has been held near full deflection.
   *
   * A tap is a gentle, protected correction; a *sustained* full-stick hold is a
   * deliberate request for a full aileron roll. Timing the hold is what lets the
   * assisted law offer both from the same key: below the threshold the bank
   * protection still catches an accidental over-bank, and past it the cap is
   * lifted so the aircraft rolls all the way round without dropping to a manual
   * law. Reset the instant the stick eases, so the next tap is protected again.
   */
  private rollHoldTime = 0;
  /** Previous frame's commanded roll rate, for the slew limit. */
  private lastRollRateCommand = 0;
  /**
   * False until the reference has been synchronised to the airframe once.
   *
   * A fresh controller has no idea what attitude it has been handed — a respawn
   * mid-turn, or control passing back from direct law. Adopting the measured
   * bank exactly once, rather than continuously, is the whole trick: continuous
   * adoption makes the reference a neutral integrator that follows the aircraft
   * wherever the spiral mode walks it, so a set bank quietly bleeds off over
   * ten seconds instead of being held.
   */
  private hasReference = false;
  /** Standing elevator bias the trim integrator has worked out. */
  private autoTrim = 0;
  /** Smoothed departure severity, so the recovery layer fades rather than snaps. */
  private departure = 0;

  private readonly state: ControlTelemetry = {
    law: "assisted",
    rollRateCommand: 0,
    rollRate: 0,
    bankReference: 0,
    bank: 0,
    pitchDemand: 1,
    cStar: 1,
    loadFactor: 1,
    pitchRate: 0,
    alpha: 0,
    beta: 0,
    elevator: 0,
    aileron: 0,
    rudder: 0,
    autoTrim: 0,
    alphaProtection: 0,
    gProtection: 0,
    bankProtection: 0,
    departure: 0,
    sasPitch: 0,
    sasRoll: 0,
    sasYaw: 0,
    directBlend: 0,
    effectors: createEffectorState(),
    thrustVectorShare: 0,
    turnIntensity: 0,
    steeringDemand: 0,
    turnBankTarget: 0,
    breakDemand: 0,
    speedBrake: 0,
    throttleLimit: 1,
    suppressAfterburner: false,
    energySurplus: 0,
    commandedExtraLoad: 0
  };

  /** Reused between frames; the control path allocates nothing while flying. */
  private readonly turn: TurnDirectorCommand = createTurnCommand();
  private readonly breakOutput: BreakOutput = createBreakOutput();
  private readonly breakDemandScratch: BreakDemand = {
    held: false,
    turn: 0,
    pitch: 0,
    roll: 0,
    yaw: 0
  };
  private readonly breakSenseScratch: BreakSense = {
    airspeed: 0,
    dynamicPressure: 0,
    alpha: 0,
    beta: 0,
    bank: 0,
    pitchAttitude: 0,
    loadFactor: 1,
    onGround: false,
    verticalSpeed: 0,
    altitudeAGL: Infinity,
    mach: 0
  };
  /** Smoothed speed-brake position, so the boards move rather than teleport. */
  private speedBrake = 0;

  /** The crossfade between the normal law and the manoeuvre law. */
  private readonly directBlend = new DirectLawBlend();
  /** Where the surfaces actually are; advanced at their real hinge rates. */
  private readonly effectors = createEffectorState();
  /** Where the allocator would like them to be. */
  private readonly effectorCommand = createEffectorState();
  /** Reused per frame so the control path allocates nothing while flying. */
  private readonly demandScratch: ControlDemand = { pitch: 0, roll: 0, yaw: 0 };
  private readonly directDemandScratch: ControlDemand = { pitch: 0, roll: 0, yaw: 0 };
  /** Direct Law's A/D channel; see `directSteering`. */
  private readonly directSteer = { roll: 0, pitch: 0 };

  /**
   * The inner stabilising loop, running underneath whichever law owns the stick.
   *
   * Always present, never at the same authority: Normal Law flies behind full
   * augmentation and meets a conventionally stable aeroplane, Direct Law keeps
   * barely a third of it and meets the real one.
   */
  private readonly sas = new StabilityAugmentation();

  /** Live controller state, for the development telemetry panel and tests. */
  get telemetry(): Readonly<ControlTelemetry> {
    return this.state;
  }

  reset(): void {
    this.bankReference = 0;
    this.hasReference = false;
    this.autoTrim = 0;
    this.departure = 0;
    this.rollHoldTime = 0;
    this.lastRollRateCommand = 0;
    this.sas.reset();
    this.directBlend.reset();
    resetEffectors(this.effectors);
    resetEffectors(this.effectorCommand);
    this.state.sasPitch = 0;
    this.state.sasRoll = 0;
    this.state.sasYaw = 0;
    this.state.directBlend = 0;
    this.state.thrustVectorShare = 0;
    this.state.turnIntensity = 0;
    this.state.steeringDemand = 0;
    this.state.turnBankTarget = 0;
    this.state.breakDemand = 0;
    this.state.speedBrake = 0;
    this.state.throttleLimit = 1;
    this.state.suppressAfterburner = false;
    this.state.energySurplus = 0;
    this.state.commandedExtraLoad = 0;
    this.speedBrake = 0;
  }

  /**
   * Where the surfaces are right now.
   *
   * Exposed so the visual model can be driven by the same effector state the
   * physics is using, rather than by a second, independent guess at what the
   * aircraft's control surfaces are doing.
   */
  get effectorState(): Readonly<EffectorState> {
    return this.effectors;
  }

  /**
   * Turn stick into surface deflections.
   *
   * Control authority is scaled by airspeed so the surfaces do less at high
   * speed — without it, full deflection at Mach 1 commands a rate no airframe
   * or pilot would survive, and the aircraft feels twitchy exactly where a real
   * one stiffens up.
   */
  compute(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    controls: ControlDeflection,
    dt: number
  ): void {
    this.state.law = input.law;
    this.state.bank = sense.bank;
    this.state.rollRate = sense.rollRate;
    this.state.pitchRate = sense.pitchRate;
    this.state.loadFactor = sense.loadFactor;
    this.state.alpha = sense.alpha;
    this.state.beta = sense.beta;

    // The augmentation runs before either law and is added to whatever the law
    // commands, rather than being one of the things the law computes.
    //
    // It is *not* gated on weight-on-wheels. A relaxed-stability aircraft is
    // unflyable without its stabiliser and the real one does not switch off at
    // rotation; gating it there let the divergent airframe rotate itself off the
    // runway twenty knots early, because with the augmentation absent a nose-up
    // alpha produced more nose-up rather than less. What the low-speed end
    // actually needs is a fade, not a switch: taxiing, the flow angles the loops
    // close on barely exist, and by rotation speed the augmentation is fully in.
    // ── The Normal ⇄ Direct crossfade ────────────────────────────────────────
    // Not a branch. Both laws are evaluated every frame and their outputs are
    // interpolated, because everything that differs between them is a quantity:
    // augmentation authority, surface authority, and how much of each protection
    // survives. Switching between two code paths on one frame puts a step into
    // the surface command, and a step into the surface command is a torque
    // impulse — the aircraft twitches at the moment Shift goes down, which reads
    // as the game glitching rather than the pilot taking control.
    //
    // It also gives the release for free. As the blend decays the protections
    // fade *in* progressively from wherever the aircraft actually is, so Normal
    // Law reacquires a departed aeroplane instead of snapping it: at 110° alpha
    // the alpha limiter arrives gradually rather than immediately demanding 25°.
    const directDemand = input.law === "direct" || input.directDemand;
    const baseLaw: ControlLawMode = input.law === "direct" ? "realistic" : input.law;
    const rateMagnitude = Math.hypot(sense.rollRate, sense.yawRate, sense.pitchRate);
    const blend = this.directBlend.update(
      directDemand,
      departureExtent(sense.alpha, sense.beta, rateMagnitude, airframe),
      dt
    );
    this.state.directBlend = blend;
    this.state.law = blend > 0.5 ? "direct" : baseLaw;

    const sasFade = airspeedFade(sense.airspeed);
    const sas = sasFade <= 0
      ? ZERO_SAS
      : this.sas.compute(
        {
          alpha: sense.alpha,
          beta: sense.beta,
          pitchRate: sense.pitchRate,
          rollRate: sense.rollRate,
          yawRate: sense.yawRate,
          airspeed: sense.airspeed
        },
        airframe,
        scaleAuthority(blendAuthority(NORMAL_SAS, DIRECT_SAS, blend), sasFade)
      );
    this.state.sasPitch = sas.pitch;
    this.state.sasRoll = sas.roll;
    this.state.sasYaw = sas.yaw;

    // The manoeuvre law's demands, always computed — at blend 0 they cost three
    // multiplications and are discarded.
    const direct = directManeuverLaw(
      { pitch: input.pitch, roll: input.roll, yaw: input.yaw, pitchTrim: input.pitchTrim },
      { airspeed: sense.airspeed, mach: sense.mach, alpha: sense.alpha },
      airframe,
      this.directDemandScratch
    );

    const gains = gainsForLaw(baseLaw);
    const speedRatio = THREE.MathUtils.clamp(
      sense.airspeed / Math.max(40, airframe.stallSpeed * 5),
      0,
      1
    );
    // Gain schedule: full authority at low speed where it is needed to rotate,
    // tapering to about a third at the top of the envelope.
    const authority = THREE.MathUtils.lerp(1, 0.36, speedRatio * speedRatio);

    this.updateDeparture(sense, airframe, gains, dt);

    // ── Fighter steering and Tactical Break ──────────────────────────────────
    // Both run *before* the control laws and produce nothing but demands the
    // laws below then fly. Neither touches an orientation, a heading or a rate.
    //
    // Both are faded out by the Direct blend, and that is the substance of the
    // difference between B and Shift+B: the Break is protected avionics spending
    // the airframe's capability on the pilot's behalf, and Direct Law is the
    // pilot being handed the aeroplane. They cannot both be in charge, so
    // holding Shift progressively takes the directors away — including their
    // speed-brake scheduling, which reverts to a manual full-boards dump.
    //
    // The A/D *channel* survives that handover even though the director does
    // not; `directSteering` below is what it becomes. See `LawGains.directSteering`.
    const directorAuthority = 1 - blend;
    this.runDirectors(input, sense, airframe, gains, directorAuthority);

    // Direct Law's own version of A/D: an unprotected roll-and-pull toward a
    // fixed bank, added to the manoeuvre law's demands rather than to the normal
    // law's, because at full blend the normal law's output is discarded
    // entirely. Without this the key that steers the aircraft in two laws goes
    // silently dead in the third.
    if (blend > 0.001) {
      const steer = this.directSteering(input, sense, gains, blend);
      direct.roll = THREE.MathUtils.clamp(direct.roll + steer.roll, -1, 1);
      direct.pitch = THREE.MathUtils.clamp(direct.pitch + steer.pitch, -1, 1);
    }

    const roll = this.rollCommand(input, sense, airframe, gains, dt);
    const pitch = this.pitchCommand(input, sense, airframe, gains, authority, dt);
    const yaw = this.yawCommand(input, sense, airframe, gains, roll.aileron);

    // The boards are an effector like any other: commanded here, moved at a
    // finite rate, and read back by the drag model. A digital key never becomes
    // an instantaneous full-drag device.
    const brakeCommand = sense.onGround
      ? (input.breakDemand ? 1 : 0)
      : this.breakOutput.speedBrake;
    const brakeRate = SPEED_BRAKE_RATE * dt;
    const brakeDelta = THREE.MathUtils.clamp(brakeCommand, 0, 1) - this.speedBrake;
    this.speedBrake += Math.abs(brakeDelta) <= brakeRate
      ? brakeDelta
      : Math.sign(brakeDelta) * brakeRate;
    controls.airbrake = this.speedBrake;

    // ── Departure recovery ────────────────────────────────────────────────────
    // Only reached under a genuine loss of control: high alpha *and* large
    // sideslip *and* real rotation. It does not teleport the attitude, zero the
    // rates or fake velocity — it flies the recovery a pilot would, by unloading
    // alpha, damping the rotation and using rudder rather than aileron while
    // the wing is separated.
    // Scaled by how much of the normal law is currently in charge. Holding Shift
    // through a bad manoeuvre has to mean the aircraft can genuinely depart,
    // spin, lose its energy and hit the ground — that is the price of the whole
    // envelope, and an automatic recovery running underneath would quietly make
    // Direct Law safe.
    const severity = this.departure * (1 - blend);
    let normalPitch: number;
    let normalRoll: number;
    let normalYaw: number;
    if (severity > 0.001) {
      const unload = THREE.MathUtils.clamp(-0.4 - sense.pitchRate * 0.55, -1, 0.1);
      const dampRoll = THREE.MathUtils.clamp(-sense.rollRate * 0.22, -0.5, 0.5);
      const antiSpin = THREE.MathUtils.clamp(-sense.yawRate * 0.7 + sense.beta * 0.5, -1, 1);
      normalPitch = THREE.MathUtils.lerp(pitch.elevator, unload, severity);
      normalRoll = THREE.MathUtils.lerp(roll.aileron, dampRoll, severity);
      normalYaw = THREE.MathUtils.lerp(yaw, antiSpin, severity);
    } else {
      normalPitch = pitch.elevator;
      normalRoll = roll.aileron;
      normalYaw = yaw;
    }

    // ── Blend, augment, allocate ─────────────────────────────────────────────
    // The two laws' outputs are in the same units — share of full travel per
    // axis — so interpolating them is meaningful rather than a category error.
    // Augmentation is added afterwards, because it is an inner loop that runs
    // underneath whichever law happens to own the stick.
    const demand = this.demandScratch;
    demand.pitch = THREE.MathUtils.clamp(
      THREE.MathUtils.lerp(normalPitch, direct.pitch, blend) + sas.pitch,
      -1,
      1
    );
    demand.roll = THREE.MathUtils.clamp(
      THREE.MathUtils.lerp(normalRoll, direct.roll, blend) + sas.roll,
      -1,
      1
    );
    demand.yaw = THREE.MathUtils.clamp(
      THREE.MathUtils.lerp(normalYaw, direct.yaw, blend) + sas.yaw,
      -1,
      1
    );

    this.allocateToSurfaces(demand, sense, airframe, controls, dt);

    this.state.turnIntensity = this.turn.intensity;
    this.state.steeringDemand = THREE.MathUtils.clamp(input.turn, -1, 1)
      * gainsForLaw(baseLaw).steeringRate
      * (1 - blend);
    this.state.turnBankTarget = this.turn.bankTarget;
    this.state.breakDemand = this.breakOutput.demand;
    this.state.speedBrake = this.speedBrake;
    this.state.throttleLimit = this.breakOutput.throttleLimit;
    this.state.suppressAfterburner = this.breakOutput.suppressAfterburner;
    this.state.energySurplus = this.breakOutput.energySurplus;
    this.state.commandedExtraLoad = this.turn.extraLoad;

    this.publish(
      controls,
      roll.rateCommand,
      pitch.demand,
      pitch.cStar,
      pitch.alphaProtection * (1 - blend),
      pitch.gProtection * (1 - blend),
      1 - (1 - roll.bankProtection) * (1 - blend)
    );
  }

  /**
   * Demands → surfaces → what the aerodynamics actually see.
   *
   * Three steps, and the order is the point. The allocator decides which
   * surfaces would produce the demanded moments and how much thrust vectoring to
   * fold in; the actuators then move toward that at their real hinge rates; and
   * only then are the deflections read back for the aero model. So the
   * coefficients are driven by where the surfaces *are*, not by what the control
   * law wished for — a saturated stabilator genuinely costs pitch authority,
   * and a step command cannot arrive at the airframe as a step.
   */
  private allocateToSurfaces(
    demand: ControlDemand,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    controls: ControlDeflection,
    dt: number
  ): void {
    const flow = {
      alpha: sense.alpha,
      dynamicPressureRatio: dynamicPressureRatio(sense.airspeed, airframe)
    };
    this.state.thrustVectorShare = thrustVectorShare(flow, airframe);
    allocate(demand, flow, airframe, this.effectorCommand);
    stepEffectors(this.effectors, this.effectorCommand, dt);

    const deflection = deflectionFromEffectors(this.effectors);
    controls.elevator = deflection.elevator;
    controls.aileron = deflection.aileron;
    controls.rudder = deflection.rudder;
  }

  private publish(
    controls: ControlDeflection,
    rollRateCommand: number,
    pitchDemand: number,
    cStar: number,
    alphaProtection: number,
    gProtection: number,
    bankAllowance: number
  ): void {
    this.state.rollRateCommand = rollRateCommand;
    this.state.bankReference = this.bankReference;
    this.state.pitchDemand = pitchDemand;
    this.state.cStar = cStar;
    this.state.elevator = controls.elevator;
    this.state.aileron = controls.aileron;
    this.state.rudder = controls.rudder;
    this.state.autoTrim = this.autoTrim;
    this.state.alphaProtection = alphaProtection;
    this.state.gProtection = gProtection;
    this.state.bankProtection = 1 - bankAllowance;
    this.state.departure = this.departure;
    this.state.effectors = this.effectors;
  }

  /**
   * Run the turn director and the Tactical Break for this frame.
   *
   * Both write into reused scratch objects and produce only demands. `authority`
   * is `1 − directBlend`, so holding Shift progressively takes both directors
   * away and hands the aeroplane to the pilot — the whole distinction between
   * `B + D` and `Shift + B + D`.
   */
  private runDirectors(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    gains: LawGains,
    authority: number
  ): void {
    const senseScratch = this.breakSenseScratch;
    senseScratch.airspeed = sense.airspeed;
    senseScratch.dynamicPressure = sense.dynamicPressure;
    senseScratch.alpha = sense.alpha;
    senseScratch.beta = sense.beta;
    senseScratch.bank = sense.bank;
    senseScratch.pitchAttitude = sense.pitchAttitude;
    senseScratch.loadFactor = sense.loadFactor;
    senseScratch.onGround = sense.onGround;
    senseScratch.verticalSpeed = sense.verticalSpeed;
    senseScratch.altitudeAGL = sense.altitudeAGL;
    senseScratch.mach = sense.mach;

    // The director spends `steeringLoad`, not the airframe's structural limit.
    // Steering and manoeuvring are different requests, and conflating them is
    // what made plain D a maximum-performance break turn. B lifts this back to
    // the real envelope — see `tacticalBreak`.
    turnDirector(
      input.turn * authority,
      senseScratch,
      airframe,
      gains.steeringRate,
      Math.min(gains.steeringLoad, gains.gLimit),
      this.turn
    );

    const demand = this.breakDemandScratch;
    demand.held = input.breakDemand;
    demand.turn = input.turn;
    demand.pitch = input.pitch;
    demand.roll = input.roll;
    demand.yaw = input.yaw;

    tacticalBreak(
      demand,
      senseScratch,
      airframe,
      gains.gLimit,
      // How much of the protected schedule is still in charge, 0..1. Continuous
      // rather than a threshold: this used to be `authority > 0.5`, so halfway
      // through the Shift crossfade the board scheduling, the throttle ceiling
      // and the burner suppression all changed state on one frame — a step in
      // drag and thrust, mid-manoeuvre, that the pilot had no way to account
      // for. Under full Direct Law there is no schedule at all: B is a manual
      // full-boards dump and the consequences are the pilot's, which is exactly
      // what Shift + B is for.
      authority,
      this.turn,
      this.breakOutput
    );
    // Fade the break's own demands with the same authority, so releasing into
    // Direct Law does not leave a standing g command behind.
    this.turn.extraLoad *= authority;
    this.breakOutput.demand *= authority;
  }

  /**
   * A/D under Direct Law: the same request, with the protections gone.
   *
   * The protected director answers "how much turn is physically on offer, and
   * what bank does that imply?" — a promise that the aircraft can deliver what
   * was asked. Direct Law makes no promises, so this makes none either. It rolls
   * toward a *fixed* bank and adds a pull, straight into the manoeuvre law's
   * demands, and what comes of that depends entirely on the state the aircraft
   * is in: fast and clean it is a hard, slightly over-G'd turn; slow it barely
   * banks; deep in alpha it can help the aircraft depart, which under Direct Law
   * is the pilot's business.
   *
   * The manual axes win. Any real roll deflection takes the channel away
   * completely, so `Shift + → + ↑` is the pilot flying and nothing is quietly
   * added underneath them.
   */
  private directSteering(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    gains: LawGains,
    blend: number
  ): { roll: number; pitch: number } {
    const stick = THREE.MathUtils.clamp(input.turn, -1, 1);
    const magnitude = Math.abs(stick);
    if (magnitude <= STICK_DEADBAND || sense.onGround) return ZERO_STEER;

    const manual = THREE.MathUtils.clamp(Math.abs(input.roll) / 0.25, 0, 1);
    const share = (1 - manual) * gains.directSteering * blend;
    if (share <= 0.001) return ZERO_STEER;

    const target = Math.sign(stick) * DIRECT_STEER_BANK * magnitude;
    // A plain proportional roll with rate damping. No braking curve, no bank
    // limit, no washout — if the aircraft overshoots the bank, it overshoots.
    this.directSteer.roll = THREE.MathUtils.clamp(
      ((target - sense.bank) * 1.6 - sense.rollRate * 0.3) * share,
      -1,
      1
    );
    // And the pull that turns a bank into a turn, faded in with the bank itself
    // so the aircraft rolls before it hauls. Damped on pitch rate and nothing
    // else: without that, a standing elevator command on an unprotected law is
    // a pitch-up runaway — it reached 17 g and 47° of alpha before departing,
    // which is not "a real lateral manoeuvre", it is the channel flying the
    // aeroplane into the ground. The damping settles it at a rate; it does not
    // consult alpha, load factor or the flight path, so over-G and departure
    // both remain entirely reachable.
    const pull = 0.09 * magnitude * THREE.MathUtils.smoothstep(Math.abs(sense.bank), 0.1, 0.6);
    this.directSteer.pitch = THREE.MathUtils.clamp(
      (pull - sense.pitchRate * 0.8) * share,
      -1,
      1
    );
    return this.directSteer;
  }

  /**
   * How far outside the flight envelope the aircraft actually is.
   *
   * All three conditions have to hold at once. A high-alpha pass with the ball
   * centred is a manoeuvre, not a departure, and intervening there would delete
   * exactly the flying the aircraft exists for.
   */
  private updateDeparture(
    sense: FlyByWireSense,
    airframe: AirframeModel,
    gains: LawGains,
    dt: number
  ): void {
    if (gains.departureRecovery <= 0 || sense.onGround) {
      this.departure = approach(this.departure, 0, 6, dt);
      return;
    }
    const alphaRatio = Math.abs(sense.alpha) / Math.max(0.05, airframe.stallAlpha);
    const rateMagnitude = Math.hypot(sense.rollRate, sense.yawRate, sense.pitchRate);
    const severity =
      THREE.MathUtils.smoothstep(alphaRatio, 1.15, 1.65)
      * THREE.MathUtils.smoothstep(Math.abs(sense.beta), 0.26, 0.55)
      * THREE.MathUtils.smoothstep(rateMagnitude, 1.2, 2.6)
      * gains.departureRecovery;
    // Fade in quickly, out slowly: the recovery has to arrive before the spin
    // develops, and leaving early hands back a still-departed aeroplane.
    this.departure = approach(this.departure, severity, severity > this.departure ? 7 : 1.6, dt);
  }

  /**
   * Roll: a rate command that remembers where it was let go.
   *
   * While the stick is deflected the reference simply tracks the aircraft, so
   * the loop is a pure rate command and the fighter rolls like a fighter. The
   * frame the stick centres, the reference freezes and the same loop becomes a
   * bank hold. There is no mode switch and nothing to see at the transition —
   * the commanded rate is continuous across it.
   */
  private rollCommand(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    gains: LawGains,
    dt: number
  ): { aileron: number; rateCommand: number; bankProtection: number } {
    if (!this.hasReference) {
      this.bankReference = sense.bank;
      this.hasReference = true;
    }

    const stick = THREE.MathUtils.clamp(input.roll, -1, 1);
    const magnitude = Math.abs(stick);
    const bank = sense.bank;

    // ── No aerobatic unlock ───────────────────────────────────────────────────
    // A held roll key used to lift the bank cap after about a second, so that
    // aerobatics were reachable without leaving the assisted law. That was the
    // right answer when Normal Law was the only law a player could reach; it is
    // the wrong one now. Shift is the single entrance to the whole envelope, and
    // a protected law that quietly stops protecting you if you lean on the key
    // long enough offers neither the safety a beginner needs nor the honesty an
    // experienced pilot does. Hold the key in Normal Law and the aircraft banks
    // and stays there; hold Shift as well and it rolls.
    this.rollHoldTime = 0;
    const aerobatic = 0;

    // Bank protection as a braking curve: the fastest roll rate that can still
    // be arrested in the bank remaining. Rolling *away* from the limit is never
    // restricted. With the protection off the curve keeps a third of the
    // commanded rate, so steep bank is resisted — nothing is over-banked by
    // accident — but a deliberate full deflection still rolls right round and
    // aerobatics stay available without dropping to direct law.
    const margin = Math.max(0, gains.bankLimit - Math.abs(bank));
    const brakeRate = Number.isFinite(margin) ? Math.sqrt(2 * ROLL_BRAKE * margin) : Infinity;
    let bankAllowance = 1;

    // ── The turn director owns the bank the pilot is not commanding ──────────
    // A/D and the roll axis are not rivals and must not be blended into one
    // number: they are different statements. The roll axis says "roll now", the
    // director says "be banked *there*". So the director drives the same bank
    // *reference* the roll axis leaves behind when it is released, which means
    // holding D banks the aircraft and holds it, holding → and D together lets
    // the pilot roll straight through the director's target, and releasing →
    // hands the aircraft back to the director rather than freezing it wherever
    // the manual roll happened to stop.
    //
    // The pilot always wins while the stick is deflected. That is not a
    // priority scheme — it is what "the arrows are a pure axis" means.
    const turn = this.turn;
    const directing = turn.intensity > 0.01 && magnitude <= STICK_DEADBAND;
    if (directing) {
      // ── The bank limit does not apply to the director ─────────────────────
      // `gains.bankLimit` exists to stop a *player* over-banking with the roll
      // axis and ending up somewhere they did not intend. The turn director is
      // not a player: it has already worked out the steepest bank the wing can
      // support from the load factor actually available, and clamping that to
      // the assisted law's 71° ceiling was capping the commanded turn at about
      // half the aircraft's capability. The result was the worst of both — a
      // spectacular bank angle with a turn rate a manually flown roll-and-pull
      // comfortably beat, which is precisely the wrong lesson for the control
      // that is supposed to be the easy way to turn.
      const target = turn.bankTarget;
      // Slew the reference rather than jumping it, so the aileron command that
      // comes out of the bank error below is continuous from the first frame.
      const step = TURN_REFERENCE_RATE * dt;
      const error = target - this.bankReference;
      this.bankReference += Math.abs(error) <= step ? error : Math.sign(error) * step;
      const rate = THREE.MathUtils.clamp(
        (this.bankReference - bank) * BANK_TRACK_GAIN,
        -Math.min(turn.rollRate, gains.maxRollRate),
        Math.min(turn.rollRate, gains.maxRollRate)
      );
      this.lastRollRateCommand = rate;
      const speedD = Math.max(50, sense.airspeed);
      const ff = THREE.MathUtils.clamp(
        (-airframe.clP * ((rate * airframe.span) / (2 * speedD)))
          / Math.max(0.01, airframe.clAileron),
        -0.85,
        0.85
      );
      return {
        aileron: THREE.MathUtils.clamp(ff + (rate - sense.rollRate) * ROLL_RATE_GAIN, -1, 1),
        rateCommand: rate,
        bankProtection: 1
      };
    }

    let rateCommand: number;
    if (magnitude > STICK_DEADBAND) {
      // Stick deflected: rate command, with the reference following the
      // aircraft so releasing holds whatever bank has been reached.
      this.bankReference = bank;
      rateCommand = stick * gains.maxRollRate;
      const increasingBank = bank === 0 || Math.sign(rateCommand) === Math.sign(bank);
      if (increasingBank) {
        // With protection off, a third of the rate always survives. With it on,
        // the floor starts at zero (fully protected tap) and lifts toward the
        // full commanded rate as the hold passes the tap threshold — that is
        // what turns a held key into a continuous roll.
        const floor = input.envelopeProtection
          ? Math.abs(rateCommand) * aerobatic
          : Math.abs(rateCommand) * 0.34;
        const capped = Math.min(Math.abs(rateCommand), Math.max(brakeRate, floor));
        bankAllowance = capped / Math.max(1e-6, Math.abs(rateCommand));
        rateCommand = Math.sign(rateCommand) * capped;
      }
    } else {
      // ── Stick centred: hold the bank the pilot left behind ─────────────────
      //
      // …except where "bank" has stopped being a meaningful thing to hold.
      //
      // Bank is an Euler angle, and it degenerates twice. Pointed at the
      // vertical it is numerically ill-conditioned — a fuselage standing on end
      // has no wings-level to seek, and the measured value swings through
      // ±180° on numerical noise. Over the top of a loop it is a perfectly
      // well-defined 180°, and seeking zero from there is the law rolling the
      // aircraft *out* of the manoeuvre the pilot is in the middle of flying.
      //
      // Both showed up as the same symptom: hold ↑ from level and the aeroplane
      // pitched up to the vertical, went inverted, and then wandered off in a
      // near-ballistic climb with the wings sawing back and forth, having never
      // come over the top. It looked like a pitch limit. It was the roll loop.
      //
      // So the bank *reference* is faded out in both cases, and the loop keeps
      // its rate-damping term. The aircraft then simply holds whatever attitude
      // it has been left in — which is what a bank hold is for anyway — instead
      // of hunting an angle that either does not exist or is not wanted.
      const vertical = 1 - THREE.MathUtils.smoothstep(
        Math.abs(sense.pitchAttitude),
        1.15,
        1.45
      );
      const looping = 1 - THREE.MathUtils.smoothstep(Math.abs(input.pitch), 0.3, 0.75);
      const holdAuthority = vertical * looping;
      if (holdAuthority < 0.999) {
        // Adopt the measured bank in proportion, so there is nothing to snap
        // back to when the aircraft returns to ordinary flight.
        this.bankReference = THREE.MathUtils.lerp(bank, this.bankReference, holdAuthority);
      }

      if (input.envelopeProtection && Math.abs(this.bankReference) > gains.bankHold) {
        // Only *steep* banks roll out, and only to the edge of the hold band.
        // Snapping to wings-level on every release means the aircraft cannot be
        // left in a turn at all, and you have to hold the stick for the whole
        // circle.
        const edge = Math.sign(this.bankReference) * gains.bankHold;
        this.bankReference = approach(
          this.bankReference,
          edge,
          BANK_WASHOUT * holdAuthority,
          dt
        );
      }
      if (input.envelopeProtection && holdAuthority > 0.999) {
        this.bankReference = THREE.MathUtils.clamp(
          this.bankReference,
          -gains.bankLimit,
          gains.bankLimit
        );
      }
      rateCommand = THREE.MathUtils.clamp(
        (this.bankReference - bank) * BANK_TRACK_GAIN * holdAuthority,
        -gains.maxRollRate,
        gains.maxRollRate
      );
    }

    // Past the hard limit — arrived at through a departure, a gust or direct
    // law — add a gentle roll back toward it. This is a tendency, not a snap,
    // and it is part of the protection rather than something imposed on a pilot
    // who has deliberately turned the protection off. It is faded out near the
    // vertical and during a sustained pull for the same reason the bank hold is:
    // there is no over-bank to correct when the aircraft is on its nose or
    // halfway round a loop.
    const excess = Math.abs(bank) - gains.bankLimit;
    const rollBackAllowed = Math.abs(input.pitch) < 0.3
      && Math.abs(sense.pitchAttitude) < 1.15;
    if (input.envelopeProtection && excess > 0 && rollBackAllowed) {
      // Faded out while a deliberate roll is unlocked, so the roll-back tendency
      // does not fight the very rotation the held key is asking for.
      rateCommand -= (1 - aerobatic) * Math.sign(bank) * Math.min(excess * 1.6, 1.2);
    }

    // ── Slew-limit the commanded rate ─────────────────────────────────────────
    // The bank protection is a braking curve, `√(2·a·margin)`, whose derivative
    // grows without bound as the margin closes: arriving at the limit quickly,
    // the commanded rate can collapse by most of its value inside one frame.
    // That is the hard stop the curve exists to avoid, reintroduced at the very
    // last moment — and it was previously masked by the aerobatic unlock holding
    // the command up.
    //
    // A commanded rate is an internal signal, and there is no reason for it ever
    // to be discontinuous. Limiting how fast it may change makes the protection
    // smooth at the limit as well as away from it.
    // Scoped to the deflected case only. With the stick centred the loop is a
    // bank hold, and its command is already smooth and small; limiting it there
    // as well simply delays the roll stopping, which overshoots the bank the
    // pilot was aiming for and then wanders away from it.
    if (magnitude > STICK_DEADBAND) {
      const slew = ROLL_COMMAND_SLEW * dt;
      rateCommand = THREE.MathUtils.clamp(
        rateCommand,
        this.lastRollRateCommand - slew,
        this.lastRollRateCommand + slew
      );
    }
    this.lastRollRateCommand = rateCommand;

    // Model-based feed-forward: the aileron deflection this airframe actually
    // needs to *sustain* the commanded rate, from its own roll-damping
    // derivative. Without it a proportional loop always runs 20-30 % short of
    // the rate it was asked for, and the shortfall changes with speed — which
    // is precisely the "unpredictable" part of a keyboard roll.
    const speed = Math.max(50, sense.airspeed);
    const feedForward = THREE.MathUtils.clamp(
      (-airframe.clP * ((rateCommand * airframe.span) / (2 * speed))) / Math.max(0.01, airframe.clAileron),
      -0.85,
      0.85
    );
    const aileron = THREE.MathUtils.clamp(
      feedForward + (rateCommand - sense.rollRate) * ROLL_RATE_GAIN,
      -1,
      1
    );
    return { aileron, rateCommand, bankProtection: bankAllowance };
  }

  /**
   * Pitch: a C* demand with continuous alpha and g protection.
   *
   * Lift acts perpendicular to the wings, so in a bank only cos φ of it opposes
   * gravity: holding the flight path needs n = 1/cos φ. That compensation is
   * always on rather than gated behind "the pilot is not touching pitch" —
   * gating it meant a bank produced no turn at all unless the stick happened to
   * be centred.
   */
  private pitchCommand(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    gains: LawGains,
    authority: number,
    dt: number
  ): {
    elevator: number;
    demand: number;
    cStar: number;
    alphaProtection: number;
    gProtection: number;
  } {
    const stick = THREE.MathUtils.clamp(input.pitch + input.pitchTrim, -1, 1);

    if (sense.onGround) {
      // Rotation is a direct pitch-rate command. A load-factor loop is
      // meaningless with the wheels carrying the weight — it would demand 1 g
      // of lift the wing cannot make at taxi speed and hold full nose-up.
      this.autoTrim = 0;
      // Fade the nose-up command out as the liftoff attitude is reached, so the
      // nose rises to it and holds rather than pitching the aircraft over onto
      // its tail. Nose-down authority is never faded — the pilot can always
      // lower the nose back to the runway.
      const attitudeFade = stick > 0
        ? 1 - THREE.MathUtils.smoothstep(
          sense.pitchAttitude,
          GROUND_ROTATE_ATTITUDE * 0.6,
          GROUND_ROTATE_ATTITUDE
        )
        : 1;
      const rateCommand = stick * GROUND_PITCH_RATE * attitudeFade;
      const elevator = THREE.MathUtils.clamp((rateCommand - sense.pitchRate) * 1.15, -1, 1);
      return { elevator, demand: rateCommand, cStar: sense.pitchRate, alphaProtection: 0, gProtection: 0 };
    }

    // ── Protections ───────────────────────────────────────────────────────────
    // Both are continuous authority reductions, not switches. As the aircraft
    // approaches a limit the share of nose-up (or nose-down) command that
    // survives is faded toward zero, so the stick progressively stops producing
    // more of whatever is running out. The pilot feels the aircraft giving them
    // everything physics safely allows, rather than the game ignoring them.
    const alphaLimit = airframe.stallAlpha * gains.alphaProtection;
    const alphaUsed = THREE.MathUtils.smoothstep(sense.alpha, alphaLimit * 0.72, alphaLimit);
    const gUsed = THREE.MathUtils.smoothstep(sense.loadFactor, gains.gLimit * 0.78, gains.gLimit);
    const negativeGUsed = THREE.MathUtils.smoothstep(
      -sense.loadFactor,
      -gains.gLimitNegative * 0.75,
      -gains.gLimitNegative
    );

    // ── Pitch attitude protection is a *terrain* protection ──────────────────
    // Alpha and g protection alone do not stop a held back-stick from flying a
    // loop — the aircraft is comfortably inside its envelope the whole way
    // round — and a first-time player holding ↑ into a loop off the runway is
    // the "runaway from a long keypress" this exists to prevent.
    //
    // It used to apply everywhere, and that was wrong. At altitude it made the
    // assisted law's vertical axis *stop working*: holding ↑ walked the nose up
    // to about 62° and then stalled there permanently, load factor decaying to
    // half a g, with no way to continue over the top. That is not protection,
    // it is a wall — and it contradicted the one thing the vertical axis is for,
    // which is bending the flight path continuously in whichever direction the
    // pilot is asking for, loop included.
    //
    // So the limit is scheduled on height above terrain instead of applied as a
    // universal attitude clamp. Low down it is exactly as before and a held key
    // cannot fly a beginner into the ground; a few hundred metres up it is gone,
    // and Assisted will fly a complete loop when the aircraft has the energy for
    // one. Alpha and g protection still apply throughout, which is what keeps
    // the loop a *protected* loop rather than a departure.
    const groundBound = Number.isFinite(sense.altitudeAGL)
      ? 1 - THREE.MathUtils.smoothstep(sense.altitudeAGL, LOOP_FLOOR_AGL, LOOP_FLOOR_AGL * 4)
      : 0;
    const limited = input.envelopeProtection && groundBound > 0.001;
    const pitchUpUsed = limited && Number.isFinite(gains.pitchLimitUp)
      ? groundBound * THREE.MathUtils.smoothstep(
        sense.pitchAttitude,
        gains.pitchLimitUp * 0.62,
        gains.pitchLimitUp
      )
      : 0;
    const pitchDownUsed = limited && Number.isFinite(gains.pitchLimitDown)
      ? groundBound * THREE.MathUtils.smoothstep(
        -sense.pitchAttitude,
        gains.pitchLimitDown * 0.62,
        gains.pitchLimitDown
      )
      : 0;

    const noseUpAllowed = (1 - alphaUsed) * (1 - gUsed) * (1 - pitchUpUsed);
    const noseDownAllowed = (1 - negativeGUsed) * (1 - pitchDownUsed);

    // ── Neutral stick holds the flight path, not one g ────────────────────────
    // Steady flight at climb angle γ needs lift = W·cos γ, so the load factor
    // that *sustains* a climb is cos γ — not 1. Commanding a flat 1 g leaves a
    // standing lift excess of W(1 − cos γ), which curves the trajectory upward:
    // with the stick centred the nose creeps up, that grows γ, which grows the
    // excess, which lifts the nose further. It is a slow divergence with no
    // equilibrium short of the vertical, and it is why a hands-off aircraft
    // wandered from 29° to 38° of pitch and 26 000 ft in fifty seconds with the
    // pilot commanding nothing at all.
    //
    // Compensating with cos(pitch attitude) makes centred stick mean "hold the
    // path you are on", level or climbing, which is both the correct
    // flight-path-stable behaviour and the only one a player can predict.
    // ── The turn compensation has to reach the load a steep turn needs ───────
    // A level turn at bank φ needs n = 1/cos φ, and this is the term that
    // supplies it. It used to be capped at 4 g, which quietly broke every turn
    // steeper than 76°: the aircraft would roll to the bank it was asked for,
    // refuse to pull more than 4 g, and then *mush* — descending out of the turn
    // at a fraction of the heading rate it should have had. Holding D produced a
    // spectacular 78° of bank and about 7°/s of actual turn, which is the
    // "I can see it bank but the nose isn't going anywhere" complaint restated
    // as a number.
    //
    // The cap is now the law's own structural limit, which is what it should
    // always have been. The thing it was really guarding against — an unusual
    // attitude demanding a load factor the wing cannot make — is already handled
    // properly downstream by `noseUpAllowed`, which fades the authority out
    // continuously as alpha and g run out. A fixed number here could only ever
    // be wrong at one speed.
    // Faded out toward the vertical, where bank is ill-conditioned: on the way
    // over the top `cos φ` swings through zero and the 1/cos φ turn
    // compensation becomes an enormous demand for a "level turn" the aircraft
    // is nowhere near flying. Near the vertical the level-turn hold is simply
    // not a thing that exists, so it is faded to a plain 1 g reference and the
    // pilot's own pull owns the axis.
    const levelTurn = 1 - THREE.MathUtils.smoothstep(
      Math.abs(sense.pitchAttitude),
      1.15,
      1.45
    );
    const cosBank = Math.max(0.1, THREE.MathUtils.lerp(1, Math.cos(sense.bank), levelTurn));
    const pathHold = Math.cos(THREE.MathUtils.clamp(sense.pitchAttitude, -1.45, 1.45));
    const holdG = Math.min(pathHold / cosBank, gains.gLimit);
    // A level turn is not a zero-pitch-rate condition: the nose has to track
    // round the horizon at q = (g/V)·sin φ·tan φ. Since C* counts pitch rate as
    // part of the demand, leaving that term out means the loop reads a
    // correctly-flown turn as *over*-pulling and quietly lets the nose drop —
    // roughly 150 m of altitude in fifteen seconds at 45°. Adding the pitch rate
    // the turn genuinely requires makes the compensation exact at any bank.
    const turnPitchRate = levelTurn * Math.min(
      2.5,
      (CSTAR_CROSSOVER * Math.abs(Math.sin(sense.bank) * Math.tan(THREE.MathUtils.clamp(sense.bank, -1.4, 1.4))))
      / Math.max(60, sense.airspeed)
    );
    const holdCStar = holdG + turnPitchRate;

    // The directors' load demand rides on top of the pilot's own stick, through
    // the same protections. That is what makes the Break "aggressive protected
    // avionics" rather than a second law: at 480 kt the aircraft delivers nearly
    // all of it, near the stall `noseUpAllowed` eats nearly all of it, and
    // neither case is special-cased anywhere.
    const directorLoad = this.turn.extraLoad;
    const directorTerm = directorLoad >= 0
      ? directorLoad * noseUpAllowed
      : directorLoad * noseDownAllowed;

    let demand = stick >= 0
      ? holdCStar + stick * gains.pullDemand * noseUpAllowed
      : holdCStar + stick * gains.pushDemand * noseDownAllowed;
    demand += directorTerm;
    demand = THREE.MathUtils.clamp(demand, gains.gLimitNegative, gains.gLimit + 6);

    // C*: load factor blended with pitch rate. The pitch-rate term is what makes
    // the nose answer *immediately* at low speed, where waiting for the wing to
    // build g would feel like a delay; the load-factor term is what keeps a pull
    // at Mach 1.5 from being a structural event.
    const cStar = sense.loadFactor + (CSTAR_CROSSOVER / GRAVITY) * sense.pitchRate;
    const error = demand - cStar;

    // ── Auto-trim ─────────────────────────────────────────────────────────────
    // A proportional loop cannot hold a demand exactly; the residual error is
    // the standing elevator bias the pilot would otherwise trim out by hand. An
    // integrator removes it — but only while the aircraft is somewhere an
    // integrator makes sense. It stops during manoeuvring, near the stall and
    // on the ground, so it can never wind up and hand back a kick on release.
    // "Steady flight" is a narrow definition on purpose. The integrator has no
    // way of knowing whether a persistent error is a trim residual or a
    // manoeuvre it should keep out of, so it only runs where the two cannot be
    // confused: stick centred, wings roughly level, nose near the horizon, no
    // meaningful rotation and well clear of the stall. Outside that it freezes
    // where it is rather than winding up — a saturated integrator is a standing
    // nose-up command the pilot never asked for, and it will fly the aircraft
    // into a climb on its own.
    const manoeuvring = Math.abs(stick) > 0.12
      || Math.abs(sense.loadFactor - 1) > 0.7
      || Math.abs(sense.bank) > 0.7
      || Math.abs(sense.pitchAttitude) > 0.3
      || Math.abs(sense.pitchRate) > 0.06
      || alphaUsed > 0.25
      || this.turn.intensity > 0.02
      || this.departure > 0.01;
    if (gains.autoTrimGain > 0 && !manoeuvring) {
      this.autoTrim = THREE.MathUtils.clamp(
        this.autoTrim + error * gains.autoTrimGain * dt,
        -AUTO_TRIM_LIMIT,
        AUTO_TRIM_LIMIT
      );
    } else if (gains.autoTrimGain <= 0) {
      this.autoTrim = 0;
    }

    let command = error * CSTAR_GAIN * authority + this.autoTrim;
    // The protections only ever remove authority in the direction that is
    // running out; recovery in the opposite direction stays available at any
    // alpha or load factor.
    if (command > 0) command *= noseUpAllowed;
    else command *= noseDownAllowed;

    return {
      elevator: THREE.MathUtils.clamp(command, -1, 1),
      demand,
      cStar,
      alphaProtection: alphaUsed,
      gProtection: gUsed
    };
  }

  /**
   * Yaw: pilot rudder plus turn coordination.
   *
   * A banked turn needs rudder to stay balanced; without it the nose slides out
   * of the turn and the aircraft skids. Real fly-by-wire does this silently,
   * and it is most of why an assisted turn feels clean.
   *
   * The damper closes the loop on measured sideslip, which is what a real turn
   * coordinator does. Feeding forward from bank angle only guesses at the slip
   * the turn will produce; driving the measured value to zero handles adverse
   * yaw, the established turn and a gust identically. Positive beta means the
   * relative wind is from the right, i.e. the nose is left of the velocity
   * vector — so the correction is right rudder, the same sign as beta. Getting
   * this backwards drove the slip it was meant to remove.
   *
   * The damper stands down while the pilot is on the pedals: a deliberate slip,
   * a crosswind landing or a flat-plate yaw all need the sideslip the damper
   * exists to remove.
   */
  private yawCommand(
    input: FlyByWireInput,
    sense: FlyByWireSense,
    airframe: AirframeModel,
    gains: LawGains,
    aileron: number
  ): number {
    if (sense.onGround) {
      // ── Taxiing ─────────────────────────────────────────────────────────────
      // On the ground A/D is what it looks like: nosewheel steering. Airborne it
      // asks for a coordinated turn, which is meaningless with the weight on the
      // wheels — there is no lift vector to roll — so `TurnDirector` stands down
      // and the demand arrives here instead, where the aircraft actually steers.
      //
      // A player who has just learned that A/D turns the aeroplane should not
      // have to discover that it does nothing until the wheels leave the ground.
      // Q/E remain the same axis, so both work and they simply add.
      //
      // Scaled below full pedal: the nosewheel is geared down from the rudder on
      // a real aircraft, and a taxi turn wants to be deliberate rather than a
      // pivot. The damper stays behind both, so a crosswind cannot start a
      // ground loop while the controls are centred.
      const steer = THREE.MathUtils.clamp(input.yaw + input.turn * TAXI_STEER_AUTHORITY, -1, 1);
      return THREE.MathUtils.clamp(
        steer + sense.groundHeadingError * 2.6 - sense.yawRate * 2.2,
        -1,
        1
      );
    }
    // ── Pilot rudder and turn coordination, together ─────────────────────────
    // These used to be exclusive: any pedal input switched the coordinator off
    // entirely. That put a discontinuity at the deadband — a hair of rudder
    // deleted every bit of yaw damping the aircraft had — and it meant a pilot
    // could not add a touch of rudder to a coordinated turn without the turn
    // stopping being coordinated.
    //
    // So both run, and the coordinator is faded out in proportion to how much
    // pedal the pilot is actually using. A light touch is a nudge inside a
    // coordinated turn; full pedal is a deliberate slip, a knife-edge or a
    // departure entry, and by then the coordinator is gone. Q/E remain a pure
    // yaw axis throughout: nothing here produces bank, pitch, or a heading.
    const pedal = THREE.MathUtils.clamp(input.yaw, -1, 1);
    const pedalMagnitude = Math.abs(pedal);
    // Normal law commands a yaw *rate*, not unlimited rudder deflection. Raw
    // rudder at speed drove the lightly damped Dutch-roll mode past 600°/s,
    // which looked like a random teleport rather than a turn.
    //
    // ── Why the commanded rate is scheduled with q̄ ──────────────────────────
    // A flat 0.7 rad/s at every speed made the pedals the *best* turning control
    // in the aircraft: at 500 kt, full rudder settled into a 20° skid that swung
    // the nose round faster than a properly flown 78° banked turn did. That is
    // both wrong and backwards — it rewarded flying the aeroplane sideways, and
    // it made Q/E indistinguishable from a turn command, which is exactly what
    // splitting them from A/D was meant to end.
    //
    // A real pedal is a force the pilot pushes against, and the sideslip it buys
    // falls away as dynamic pressure rises, because the fin is fighting back
    // harder. Scheduling the commanded rate the same way keeps full authority
    // where the rudder genuinely matters — slow, high alpha, post-stall nose
    // pointing, spin entry and recovery — and makes it a firm slip rather than a
    // flat skid at the top of the envelope.
    // The high-q end was still too generous. Measured on *track* rather than on
    // nose heading, six seconds of full pedal at cruise curved the flight path
    // about as far as a full navigation turn on A/D did — so the rudder was
    // still a competitive way of getting somewhere, which is the exact lesson
    // splitting Q/E from A/D exists to prevent. A sustained bootful of rudder at
    // 300 m/s should feel like fighting the aeroplane, not like an alternative
    // turn control.
    const pedalAuthority = THREE.MathUtils.lerp(
      0.75,
      0.13,
      dynamicPressureRatio(sense.airspeed, airframe)
    );
    const pilotRudder = pedalMagnitude > STICK_DEADBAND
      ? THREE.MathUtils.clamp((pedal * pedalAuthority - sense.yawRate) * 0.9, -1, 1)
      : 0;

    // Aileron produces adverse yaw, and the amount is known: cancel it directly
    // rather than waiting for the sideslip it causes to show up in beta. That
    // feed-forward is what keeps a rolling entry clean instead of fishtailing
    // into the turn and then correcting.
    const adverseYaw = aileron * 0.07;
    const damper = sense.beta * 0.95 - sense.yawRate * 0.62 + adverseYaw;
    // A commanded turn asks for tighter coordination than ordinary flight, so
    // the nose tracks round the turn instead of sliding out of it — the single
    // behaviour that makes A/D read as "the fighter is steering".
    const coordination = Math.max(gains.coordination, this.turn.coordination);
    const damperShare = Math.max(0, 1 - pedalMagnitude * 1.6);
    const coordinated = THREE.MathUtils.clamp(
      damper * coordination * damperShare,
      -0.75,
      0.75
    );
    return THREE.MathUtils.clamp(pilotRudder + coordinated, -1, 1);
  }
}
