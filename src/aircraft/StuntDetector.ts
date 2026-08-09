import * as THREE from "three";
import { BODY_FORWARD, BODY_RIGHT, BODY_UP, type FlightState } from "./FlightDynamics";

export interface StuntEvent {
  id: string;
  name: string;
  /** Short encouraging line shown under the name. */
  flavour: string;
  /** Style points awarded. */
  points: number;
}

interface Tracker {
  /** Radians of pitch rotation accumulated in the current arc. */
  pitchArc: number;
  /** Radians of roll rotation accumulated in the current arc. */
  rollArc: number;
  /** Heading when the current pitch arc began. */
  arcStartHeading: number;
  /** Altitude when the current pitch arc began. */
  arcStartAltitude: number;
  /** Seconds spent continuously knife-edge. */
  knifeEdgeTime: number;
  /** Seconds spent continuously inverted. */
  invertedTime: number;
  /** Seconds spent continuously above the cobra alpha threshold. */
  cobraTime: number;
  /** Peak alpha reached during the current high-alpha excursion. */
  cobraPeakAlpha: number;
  /** Airspeed when the high-alpha excursion began. */
  cobraEntrySpeed: number;
  /** Pitch arc when the high-alpha excursion began. */
  cobraEntryArc: number;
  /** Steepest flight-path angle seen during the excursion, radians. */
  cobraMaxPathAngle: number;
}

/** Alpha (radians) above which we consider the aircraft to be in a cobra. */
const COBRA_ALPHA = 1.15; // ~66°

/**
 * Who is currently entitled to fly a scored manoeuvre.
 *
 * The player earns it by holding Shift. The Zen autopilot and the flight-school
 * instructor claim it explicitly for the duration of a demonstration and drop it
 * again when control returns — so an AI can show a Cobra without the player
 * being able to collect one by holding the stick back in Normal Law.
 */
export type ManeuverSource = "player" | "training" | "zen";

export interface ManeuverAuthority {
  source: ManeuverSource;
  active: boolean;
  /** Increments on each new session; lets consumers tell one apart from the next. */
  sessionId: number;
}

/**
 * Seconds a session stays open after authority is dropped.
 *
 * Long enough for a Cobra's recovery to complete and be scored — the detector
 * intentionally waits for the aircraft to fly away cleanly before naming one,
 * and the natural way to fly it is to release Shift and let Normal Law catch the
 * departure. Short enough that it is not a loophole for scoring ordinary flight.
 */
const RECOVERY_GRACE = 1.8;
const FULL_TURN = Math.PI * 2;

/**
 * Watches the flight state and names the maneuvers the player flies.
 *
 * Everything is derived from accumulated rotation arcs rather than from
 * snapshots of attitude, so a loop is recognised as "one full 2π of pitch
 * rotation" regardless of where it started or how fast it was flown. Arcs reset
 * whenever the aircraft settles back into level flight, which is what separates
 * one maneuver from the next.
 */
export class StuntDetector {
  private readonly tracker: Tracker = {
    pitchArc: 0,
    rollArc: 0,
    arcStartHeading: 0,
    arcStartAltitude: 0,
    knifeEdgeTime: 0,
    invertedTime: 0,
    cobraTime: 0,
    cobraPeakAlpha: 0,
    cobraEntrySpeed: 0,
    cobraEntryArc: 0,
    cobraMaxPathAngle: 0
  };

  /** Cooldown so one maneuver doesn't fire repeatedly while it completes. */
  private cooldown = 0;

  /**
   * A high-alpha excursion that looked like a cobra and is waiting to be
   * confirmed by the aircraft settling back into level flight.
   */
  private pendingCobra: {
    peak: number;
    bled: number;
    entryArc: number;
    direction: number;
    timer: number;
  } | null =
    null;

  private readonly forward = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly right = new THREE.Vector3();

  /** Total style points earned this session. */
  totalPoints = 0;

  /**
   * Whether a manoeuvre session is currently open.
   *
   * The detector used to watch every second of flight and score whatever it
   * happened to see, which made a Cobra something that could occur by accident
   * during ordinary handling. Now a manoeuvre has to be *claimed*: the player
   * claims it by holding Shift, and the AI instructors claim it explicitly when
   * demonstrating. Arcs only accumulate inside a claimed session, so normal
   * flight — however enthusiastic — cannot produce a score.
   */
  private authority: ManeuverAuthority = { source: "player", active: false, sessionId: 0 };
  /**
   * Seconds of grace remaining after authority is dropped.
   *
   * Without this the gating would break the one manoeuvre it most needs to
   * allow. A Cobra is deliberately scored on *recovery* — the detector waits to
   * see the aircraft fly away cleanly before naming it — and the natural way to
   * fly one is to release Shift and let Normal Law catch the departure. Ending
   * the session the instant the key comes up would therefore discard every
   * correctly flown Cobra in the game.
   */
  private grace = 0;

  /**
   * Advance the detector. Returns a stunt event on the frame one completes,
   * otherwise null.
   */
  /**
   * Open or close the manoeuvre session.
   *
   * Called every frame with whether anyone currently holds authority. Opening a
   * session resets the arcs, so a manoeuvre is measured from the moment it was
   * claimed rather than including whatever the aircraft was doing beforehand.
   */
  setAuthority(active: boolean, source: ManeuverSource, state: FlightState): void {
    if (active && !this.authority.active) {
      this.authority = {
        source,
        active: true,
        sessionId: this.authority.sessionId + 1
      };
      this.grace = 0;
      this.resetArcs(state);
      return;
    }
    if (active) {
      this.authority.source = source;
      this.grace = 0;
      return;
    }
    if (this.authority.active) {
      this.authority.active = false;
      this.grace = RECOVERY_GRACE;
    }
  }

  /** The live session, for the HUD and for tests. */
  get maneuverAuthority(): Readonly<ManeuverAuthority> {
    return this.authority;
  }

  /** True while arcs are accumulating — a claimed session, or its grace period. */
  get scoring(): boolean {
    return this.authority.active || this.grace > 0;
  }

  update(state: FlightState, dt: number): StuntEvent | null {
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (!this.authority.active) this.grace = Math.max(0, this.grace - dt);

    this.forward.copy(BODY_FORWARD).applyQuaternion(state.orientation);
    this.up.copy(BODY_UP).applyQuaternion(state.orientation);
    this.right.copy(BODY_RIGHT).applyQuaternion(state.orientation);

    if (state.landed) {
      this.resetArcs(state);
      return null;
    }

    // Outside a claimed session nothing accumulates and nothing scores. The
    // arcs are reset rather than merely frozen, so the next session starts from
    // zero instead of inheriting a half-completed rotation from ordinary flight.
    if (!this.scoring) {
      this.resetArcs(state);
      this.pendingCobra = null;
      return null;
    }

    const tracker = this.tracker;

    // Accumulate rotation. Body rates are already in radians/second.
    tracker.pitchArc += -state.angularVelocity.x * dt;
    tracker.rollArc += -state.angularVelocity.z * dt;

    const level = this.isLevel();

    // ── Cobra ───────────────────────────────────────────────────────────────
    // High alpha, sustained, with the flight path still roughly forward and
    // level. Detected on *recovery* so we can report how much speed it scrubbed.
    // The defining trait of a cobra is that the *flight path* stays level while
    // the nose swings up — the aircraft keeps travelling the way it was going.
    // A loop also passes through high alpha, so without these extra checks the
    // cobra would fire mid-loop, reset the arc, and the loop would never be
    // recognised at all.
    const pathAngle = Math.abs(
      Math.atan2(state.velocity.y, Math.hypot(state.velocity.x, state.velocity.z))
    );

    if (Math.abs(state.alpha) > COBRA_ALPHA) {
      if (tracker.cobraTime === 0) {
        tracker.cobraEntrySpeed = state.airspeed;
        tracker.cobraEntryArc = tracker.pitchArc;
        tracker.cobraMaxPathAngle = 0;
      }
      tracker.cobraTime += dt;
      tracker.cobraPeakAlpha = Math.max(tracker.cobraPeakAlpha, Math.abs(state.alpha));
      tracker.cobraMaxPathAngle = Math.max(tracker.cobraMaxPathAngle, pathAngle);
    } else if (tracker.cobraTime > 0) {
      const held = tracker.cobraTime;
      const peak = tracker.cobraPeakAlpha;
      const bled = tracker.cobraEntrySpeed - state.airspeed;
      const arcTravelled = Math.abs(tracker.pitchArc - tracker.cobraEntryArc);
      const stayedLevel = tracker.cobraMaxPathAngle < 0.5;
      tracker.cobraTime = 0;
      tracker.cobraPeakAlpha = 0;

      const looksLikeCobra =
        held > 0.3 &&
        peak > COBRA_ALPHA &&
        // Under ~150° of pitch rotation: a cobra pitches up and back, a loop
        // keeps going all the way round.
        arcTravelled < Math.PI * 0.85 &&
        stayedLevel;

      if (looksLikeCobra) {
        // Don't score it yet. A cobra is only a cobra once the nose comes back
        // down and the aircraft flies away level — if the pull simply
        // continues, this same high-alpha phase is the first quarter of a loop.
        // Awarding it immediately used to reset the arc and make loops
        // undetectable entirely.
        this.pendingCobra = {
          peak,
          bled,
          entryArc: tracker.pitchArc,
          direction: Math.sign(tracker.pitchArc - tracker.cobraEntryArc) || 1,
          timer: 0
        };
      }
    }

    if (this.pendingCobra) {
      this.pendingCobra.timer += dt;
      const continuedArc =
        (tracker.pitchArc - this.pendingCobra.entryArc) * this.pendingCobra.direction;

      if (continuedArc > Math.PI * 0.85 || this.pendingCobra.timer > 3.2) {
        // Kept rotating in the pull direction (a loop), or never settled — not
        // a cobra. Counter-rotation is the recovery itself and must not cancel a
        // valid maneuver merely because the nose travelled a long way back down.
        this.pendingCobra = null;
      } else if (this.cobraRecovered(state) && this.cooldown === 0) {
        const { peak, bled } = this.pendingCobra;
        this.pendingCobra = null;
        this.resetArcs(state);
        return this.emit({
          id: "cobra",
          name: "Pugachev's Cobra",
          flavour: `Held ${Math.round((peak * 180) / Math.PI)}° alpha and bled ${Math.round(bled)} m/s`,
          points: 500
        });
      }
    }

    // ── Knife-edge ──────────────────────────────────────────────────────────
    // Wings vertical: the body "up" axis is close to horizontal.
    if (Math.abs(this.up.y) < 0.22 && Math.abs(this.forward.y) < 0.5) {
      tracker.knifeEdgeTime += dt;
      if (tracker.knifeEdgeTime > 1.6 && this.cooldown === 0) {
        tracker.knifeEdgeTime = 0;
        return this.emit({
          id: "knife-edge",
          name: "Knife Edge",
          flavour: "Flying on the wing, holding it steady",
          points: 300
        });
      }
    } else {
      tracker.knifeEdgeTime = 0;
    }

    // ── Sustained inverted flight ───────────────────────────────────────────
    if (this.up.y < -0.55) {
      tracker.invertedTime += dt;
      if (tracker.invertedTime > 2.5 && this.cooldown === 0) {
        tracker.invertedTime = 0;
        return this.emit({
          id: "inverted",
          name: "Inverted Cruise",
          flavour: "Upside down and completely relaxed about it",
          points: 250
        });
      }
    } else {
      tracker.invertedTime = 0;
    }

    // ── Rolls ───────────────────────────────────────────────────────────────
    if (Math.abs(tracker.rollArc) >= FULL_TURN && this.cooldown === 0) {
      const turns = Math.floor(Math.abs(tracker.rollArc) / FULL_TURN);
      tracker.rollArc = 0;
      return this.emit(
        turns > 1
          ? {
              id: "multi-roll",
              name: `${turns}× Aileron Roll`,
              flavour: "Chained the rolls together",
              points: 200 * turns
            }
          : {
              id: "roll",
              name: "Aileron Roll",
              flavour: "Clean full rotation",
              points: 200
            }
      );
    }

    // ── Loops and half-loops ────────────────────────────────────────────────
    const pitchArc = Math.abs(tracker.pitchArc);
    if (pitchArc >= FULL_TURN * 0.94 && this.cooldown === 0) {
      const climbed = state.position.y - tracker.arcStartAltitude;
      this.resetArcs(state);
      return this.emit({
        id: "loop",
        name: tracker.pitchArc > 0 ? "Inside Loop" : "Outside Loop",
        flavour: `Full circle, back within ${Math.abs(Math.round(climbed))} m of where you started`,
        points: 400
      });
    }

    // A half loop that reverses heading is an Immelmann (up) or Split-S (down).
    if (pitchArc >= Math.PI * 0.92 && level && this.cooldown === 0) {
      const climbed = state.position.y - tracker.arcStartAltitude;
      const headingChange = Math.abs(angleDelta(this.heading(), tracker.arcStartHeading));
      if (headingChange > Math.PI * 0.6) {
        this.resetArcs(state);
        return this.emit(
          climbed > 60
            ? {
                id: "immelmann",
                name: "Immelmann Turn",
                flavour: `Half loop up, rolled out ${Math.round(climbed)} m higher`,
                points: 450
              }
            : {
                id: "split-s",
                name: "Split-S",
                flavour: "Half loop down, heading reversed",
                points: 420
              }
        );
      }
    }

    // Settle: once we're flying level and straight again, start a fresh arc.
    if (level && Math.abs(state.angularVelocity.x) < 0.15 && Math.abs(state.angularVelocity.z) < 0.15) {
      this.resetArcs(state);
    }

    return null;
  }

  /** Wings roughly level and the nose near the horizon. */
  private isLevel(): boolean {
    return this.up.y > 0.8 && Math.abs(this.forward.y) < 0.35;
  }

  /**
   * Has the aircraft flown away cleanly from the high-alpha excursion?
   *
   * Deliberately *not* `isLevel()`. That asks whether the nose is near the
   * horizon, which is the wrong question here: a cobra flown well ends with the
   * wing reattached, the rotation stopped and the aircraft flying away under
   * control — and quite often in a healthy climb, because the pull traded a lot
   * of speed for a nose-high flight path. Requiring the nose back inside 20° of
   * the horizon threw away correctly flown cobras that recovered into a 25°
   * climb, which reads to the player as the game simply not noticing.
   *
   * What actually defines the recovery is the wing: alpha back below the stall
   * (attached flow), the pitch rotation arrested, and the aircraft the right way
   * up. Attitude is the pilot's business.
   */
  private cobraRecovered(state: FlightState): boolean {
    return this.up.y > 0.8
      && Math.abs(state.alpha) < 0.35
      && Math.abs(state.angularVelocity.x) < 0.9;
  }

  private heading(): number {
    return Math.atan2(this.forward.x, this.forward.z);
  }

  private resetArcs(state: FlightState): void {
    const tracker = this.tracker;
    tracker.pitchArc = 0;
    tracker.rollArc = 0;
    tracker.arcStartHeading = this.heading();
    tracker.arcStartAltitude = state.position.y;
  }

  private emit(event: StuntEvent): StuntEvent {
    this.cooldown = 1.4;
    this.totalPoints += event.points;
    return event;
  }
}

/** Shortest signed difference between two angles. */
function angleDelta(a: number, b: number): number {
  let delta = (a - b) % FULL_TURN;
  if (delta > Math.PI) delta -= FULL_TURN;
  if (delta < -Math.PI) delta += FULL_TURN;
  return delta;
}
