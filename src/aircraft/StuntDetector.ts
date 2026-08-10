import type {
  ManeuverRegime,
  ManeuverSource,
  ManeuverStateSnapshot
} from "./ManeuverState";

export type { ManeuverSource } from "./ManeuverState";

export interface StuntEvent {
  id: string;
  name: string;
  /** Short encouraging line shown under the name. */
  flavour: string;
  /** Style points awarded, after every multiplier. */
  points: number;
  /** The regime it was flown in — for the tutorial's description, not for the name. */
  regime: ManeuverRegime;
  /** Who flew it. */
  source: ManeuverSource;
}

/**
 * Watches the flight state and names what the aircraft actually did.
 *
 * ## The one rule
 *
 * **The detector observes; it never causes.** Nothing in this file writes to the
 * flight state, and nothing in it reads the keyboard. It is handed the same
 * `ManeuverStateSnapshot` the camera and the tutorial see, and everything it
 * says is a statement about a measured trajectory.
 *
 * That is not a stylistic preference. It is the property that makes
 * `Shift + ↑ + E` mean "Direct Law, pitch up, right rudder" rather than "perform
 * a spin": if the detector cannot see the keys, no key combination can select a
 * manoeuvre, and the only thing left that can decide what happened is the
 * aircraft.
 *
 * ## Why detection is multi-parameter
 *
 * Single-threshold detection is wrong in both directions and the errors are not
 * symmetric — a false positive tells the player they flew something they did
 * not, which is worse than missing one.
 *
 * ```
 *   high yaw rate                 →  could be a spin, a coordinated turn, or a
 *                                    fast reposition. Not enough on its own.
 *   high alpha                    →  could be a Cobra, a loop's first quarter,
 *                                    or a slow-speed mush.
 *   steep bank + descent          →  spiral, not spin. Different recovery.
 *   rotation + separated flow +   →  a spin, and nothing else looks like this.
 *     descending + low energy
 * ```
 *
 * So every classification below is a conjunction, and the interesting ones lean
 * on `ManeuverStateSnapshot`'s already-continuous `spinSeverity`,
 * `tumbleSeverity` and `departureSeverity` rather than re-deriving them.
 */

interface Tracker {
  /** Radians of pitch rotation accumulated in the current arc. */
  pitchArc: number;
  /** Radians of roll rotation accumulated in the current arc. */
  rollArc: number;
  /** Heading when the current arc began. */
  arcStartHeading: number;
  /** Altitude when the current arc began. */
  arcStartAltitude: number;
  /** Airspeed when the current arc began. */
  arcStartSpeed: number;
  /** Peak load factor during the current arc. */
  peakLoad: number;
  /** Peak alpha during the current arc. */
  peakAlpha: number;
  /** Peak bank magnitude during the current arc. */
  peakBank: number;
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
  /** Seconds the current above-`HIGH_ALPHA` excursion has lasted. */
  passTime: number;
  passPeakAlpha: number;
  passPeakDivergence: number;
  passEntryArc: number;
  passMaxPathAngle: number;
  /** Seconds a genuine Break has been developing. */
  breakTime: number;
  /** Heading at the moment the Break began. */
  breakStartHeading: number;
  /** Airspeed and altitude at the moment the Break began. */
  breakStartSpeed: number;
  breakStartAltitude: number;
  /** Peak load factor during the current Break. */
  breakPeakLoad: number;
  /** Seconds a sustained coordinated turn has been held. */
  turnTime: number;
  /** Seconds of confirmed spin accumulated. */
  spinTime: number;
  /** Altitude when the spin was confirmed. */
  spinStartAltitude: number;
  /** Peak spin severity of the current excursion. */
  spinPeak: number;
  /** Rotation direction of the confirmed spin. */
  spinDirection: number;
  /** True once a spin has been confirmed and is waiting on its recovery. */
  spinConfirmed: boolean;
  /** Seconds since the aircraft last had a genuine departure. */
  departureTime: number;
  /** Peak departure severity of the current excursion. */
  departurePeak: number;
  /** Seconds of high-alpha yaw accumulated. */
  highAlphaYawTime: number;
  /** Heading when the high-alpha yaw began. */
  highAlphaYawStartHeading: number;
  /** Seconds spent oscillating in a falling-leaf-like state. */
  fallingLeafTime: number;
  /** Sign of the last roll-rate excursion, for counting oscillations. */
  fallingLeafSign: number;
  fallingLeafReversals: number;
}

/** Alpha (radians) above which we consider the aircraft to be in a cobra. */
const COBRA_ALPHA = 1.15; // ~66°
/**
 * Alpha above which the aircraft counts as flying a deliberate high-alpha pass.
 *
 * Set well clear of the F-22's 30° stall rather than just past it. A hard turn
 * and the top of a loop both sit in the mid-thirties for seconds at a time; a
 * high-alpha *pass* is a different thing from either, and a threshold that
 * cannot tell them apart is worse than no detection at all.
 */
const HIGH_ALPHA = 0.8; // ~46°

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
 * departure. A spin recovery takes longer still, so the grace is extended while
 * the aircraft is measurably departed rather than being one fixed number: a
 * pilot who releases Shift and then spends six seconds recovering has to be able
 * to be credited with the recovery.
 */
const RECOVERY_GRACE = 1.8;
const DEPARTED_GRACE = 9;
const FULL_TURN = Math.PI * 2;

/**
 * Difficulty weight per regime.
 *
 * Deliberately *not* "Shift or nothing". A Break turn flown in protected
 * avionics is a real manoeuvre and scores as one; Direct Law scores more because
 * the pilot is doing the work the computer would otherwise have done. Requiring
 * Shift for every point would have made two-thirds of the aircraft's repertoire
 * worthless, which is the opposite of what the control scheme is for.
 */
const REGIME_MULTIPLIER: Record<ManeuverRegime, number> = {
  assisted: 0.85,
  realistic: 1,
  "fighter-turn": 1,
  break: 1.15,
  direct: 1.4
};

export class StuntDetector {
  private readonly tracker: Tracker = createTracker();

  /** Cooldown so one maneuver doesn't fire repeatedly while it completes. */
  private cooldown = 0;

  /**
   * A high-alpha excursion that looked like a cobra and is waiting to be
   * confirmed by the aircraft settling back into controlled flight.
   */
  private pendingCobra: {
    peak: number;
    bled: number;
    entryArc: number;
    direction: number;
    timer: number;
  } | null = null;

  /** Total style points earned this session. */
  totalPoints = 0;

  private authority: ManeuverAuthority = { source: "player", active: false, sessionId: 0 };
  private grace = 0;

  /**
   * Open or close the manoeuvre session.
   *
   * A manoeuvre has to be *claimed*: the player claims it by holding Shift or by
   * commanding a Break, and the AI instructors claim it explicitly when
   * demonstrating. Arcs only accumulate inside a claimed session, so ordinary
   * flight — however enthusiastic — cannot produce a score.
   */
  setAuthority(
    active: boolean,
    source: ManeuverSource,
    snapshot: Readonly<ManeuverStateSnapshot>
  ): void {
    if (active && !this.authority.active) {
      this.authority = {
        source,
        active: true,
        sessionId: this.authority.sessionId + 1
      };
      this.grace = 0;
      this.resetArcs(snapshot);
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

  /**
   * Advance the detector. Returns a stunt event on the frame one completes,
   * otherwise null.
   */
  update(snapshot: Readonly<ManeuverStateSnapshot>, dt: number): StuntEvent | null {
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (!this.authority.active) {
      // A departed aircraft keeps its session open: the recovery is the part
      // worth scoring and it takes as long as it takes.
      if (snapshot.departureSeverity > 0.3 || snapshot.spinSeverity > 0.3) {
        this.grace = Math.max(this.grace, DEPARTED_GRACE);
      }
      this.grace = Math.max(0, this.grace - dt);
    }

    if (snapshot.onGround || snapshot.crashed) {
      this.resetArcs(snapshot);
      this.pendingCobra = null;
      return null;
    }

    if (!this.scoring) {
      this.resetArcs(snapshot);
      this.pendingCobra = null;
      return null;
    }

    const tracker = this.tracker;

    tracker.pitchArc += snapshot.pitchRate * dt;
    tracker.rollArc += snapshot.rollRate * dt;
    tracker.peakLoad = Math.max(tracker.peakLoad, snapshot.loadFactor);
    tracker.peakAlpha = Math.max(tracker.peakAlpha, Math.abs(snapshot.alpha));
    tracker.peakBank = Math.max(tracker.peakBank, Math.abs(snapshot.bank));

    const level = isLevel(snapshot);

    // Order matters below: the states the aircraft can only be in one of are
    // tested first, and the arc-based manoeuvres last, so a departure is never
    // reported as a sloppy roll.
    return (
      this.updateSpin(snapshot, dt)
      ?? this.updateTumble(snapshot, dt)
      ?? this.updateCobra(snapshot, dt, level)
      ?? this.updateHighAlphaYaw(snapshot, dt)
      ?? this.updateBreak(snapshot, dt)
      ?? this.updateTurn(snapshot, dt, level)
      ?? this.updateAttitudeHolds(snapshot, dt)
      ?? this.updateRolls(snapshot)
      ?? this.updateLoops(snapshot, level)
      ?? this.settle(snapshot)
    );
  }

  // ── Departure and spin ─────────────────────────────────────────────────────

  /**
   * Spin entry, sustained spin and spin recovery.
   *
   * The recovery is worth several times the entry, and deliberately so: getting
   * into a spin is something that happens to a pilot, and getting out of one is
   * something a pilot does.
   */
  private updateSpin(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number
  ): StuntEvent | null {
    const tracker = this.tracker;

    if (snapshot.spinSeverity > 0.5) {
      if (!tracker.spinConfirmed) {
        tracker.spinConfirmed = true;
        tracker.spinStartAltitude = snapshot.altitudeMSL;
        tracker.spinDirection = snapshot.spinDirection || Math.sign(snapshot.yawRate) || 1;
        tracker.spinTime = 0;
        if (this.cooldown === 0) {
          return this.emit(snapshot, {
            id: "spin-entry",
            name: "Spin Entry",
            flavour: `Autorotation developing to the ${tracker.spinDirection > 0 ? "right" : "left"}`,
            base: 120,
            quality: 0.6,
            recovery: 0,
            energy: 0.5
          });
        }
      }
      tracker.spinTime += dt;
      tracker.spinPeak = Math.max(tracker.spinPeak, snapshot.spinSeverity);

      // A spin that is genuinely sustained is worth naming once, on its own.
      if (tracker.spinTime > 4 && tracker.spinTime - dt <= 4 && this.cooldown === 0) {
        const lost = Math.max(0, tracker.spinStartAltitude - snapshot.altitudeMSL);
        return this.emit(snapshot, {
          id: "sustained-spin",
          name: snapshot.tumbleSeverity < 0.3 && Math.abs(snapshot.alpha) > 1.0
            ? "Flat Spin"
            : "Sustained Spin",
          flavour: `Four seconds of rotation, ${Math.round(lost)} m of altitude gone`,
          base: 200,
          quality: Math.min(1, tracker.spinPeak),
          recovery: 0,
          energy: 0.4
        });
      }
      return null;
    }

    // ── Recovery ─────────────────────────────────────────────────────────
    // Only awarded after a spin was *confirmed*, the rotation has genuinely
    // arrested, the wing has reattached, and the aircraft is flying again. All
    // four, because any three of them are also true of a spin that has simply
    // changed axis.
    if (tracker.spinConfirmed && snapshot.recovery > 0.75 && this.cooldown === 0) {
      const lost = Math.max(0, tracker.spinStartAltitude - snapshot.altitudeMSL);
      const held = tracker.spinTime;
      const peak = tracker.spinPeak;
      tracker.spinConfirmed = false;
      tracker.spinTime = 0;
      tracker.spinPeak = 0;
      this.resetArcs(snapshot);
      return this.emit(snapshot, {
        id: "spin-recovery",
        name: "Spin Recovery",
        flavour: `Rotation stopped after ${held.toFixed(1)} s and ${Math.round(lost)} m`,
        base: 750,
        quality: Math.min(1, peak),
        // Losing less height is a better recovery. 2000 m is a poor one.
        recovery: 1 - Math.min(1, lost / 2000),
        energy: Math.min(1, snapshot.airspeed / 160)
      });
    }
    return null;
  }

  private updateTumble(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number
  ): StuntEvent | null {
    const tracker = this.tracker;

    if (snapshot.departureSeverity > 0.35) {
      tracker.departureTime += dt;
      tracker.departurePeak = Math.max(tracker.departurePeak, snapshot.departureSeverity);
    }

    if (snapshot.tumbleSeverity > 0.6 && this.cooldown === 0 && tracker.departureTime > 1.2) {
      tracker.departureTime = 0;
      return this.emit(snapshot, {
        id: "tumble",
        name: "Tumble",
        flavour: `Rotating on every axis at once — ${Math.round((snapshot.rateMagnitude * 180) / Math.PI)}°/s`,
        base: 260,
        quality: Math.min(1, snapshot.tumbleSeverity),
        recovery: 0,
        energy: 0.4
      });
    }

    // ── Falling leaf ─────────────────────────────────────────────────────
    // Separated flow with the roll rate reversing repeatedly and very little
    // net rotation. Counted as reversals rather than measured as a frequency,
    // because it is the *oscillation* that names it.
    if (snapshot.separation > 0.5 && Math.abs(snapshot.rollRate) > 0.5) {
      const sign = Math.sign(snapshot.rollRate);
      if (tracker.fallingLeafSign !== 0 && sign !== tracker.fallingLeafSign) {
        tracker.fallingLeafReversals += 1;
      }
      tracker.fallingLeafSign = sign;
      tracker.fallingLeafTime += dt;
    } else if (snapshot.separation < 0.25) {
      tracker.fallingLeafReversals = 0;
      tracker.fallingLeafTime = 0;
      tracker.fallingLeafSign = 0;
    }
    if (
      tracker.fallingLeafReversals >= 4
      && tracker.fallingLeafTime > 3
      && snapshot.spinSeverity < 0.4
      && this.cooldown === 0
    ) {
      tracker.fallingLeafReversals = 0;
      tracker.fallingLeafTime = 0;
      return this.emit(snapshot, {
        id: "falling-leaf",
        name: "Falling Leaf",
        flavour: "Rocking through the stall without ever letting it become a spin",
        base: 420,
        quality: 0.8,
        recovery: 0,
        energy: 0.5
      });
    }

    // ── Departure recovery ───────────────────────────────────────────────
    // The consolation prize for a departure that never became a spin. Scored
    // once, and much lower than a spin recovery.
    if (
      tracker.departurePeak > 0.5
      && !tracker.spinConfirmed
      && snapshot.recovery > 0.8
      && this.cooldown === 0
    ) {
      const peak = tracker.departurePeak;
      tracker.departurePeak = 0;
      tracker.departureTime = 0;
      this.resetArcs(snapshot);
      return this.emit(snapshot, {
        id: "departure-recovery",
        name: "Departure Recovery",
        flavour: "Caught it before it became a spin",
        base: 320,
        quality: Math.min(1, peak),
        recovery: 1,
        energy: Math.min(1, snapshot.airspeed / 180)
      });
    }
    return null;
  }

  // ── High alpha ─────────────────────────────────────────────────────────────

  private updateCobra(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number,
    level: boolean
  ): StuntEvent | null {
    void level;
    const tracker = this.tracker;
    const pathAngle = Math.abs(snapshot.flightPathAngle);

    if (Math.abs(snapshot.alpha) > COBRA_ALPHA) {
      if (tracker.cobraTime === 0) {
        tracker.cobraEntrySpeed = snapshot.airspeed;
        tracker.cobraEntryArc = tracker.pitchArc;
        tracker.cobraMaxPathAngle = 0;
      }
      tracker.cobraTime += dt;
      tracker.cobraPeakAlpha = Math.max(tracker.cobraPeakAlpha, Math.abs(snapshot.alpha));
      tracker.cobraMaxPathAngle = Math.max(tracker.cobraMaxPathAngle, pathAngle);
    } else if (tracker.cobraTime > 0) {
      const held = tracker.cobraTime;
      const peak = tracker.cobraPeakAlpha;
      const bled = tracker.cobraEntrySpeed - snapshot.airspeed;
      const arcTravelled = Math.abs(tracker.pitchArc - tracker.cobraEntryArc);
      const stayedLevel = tracker.cobraMaxPathAngle < 0.5;
      tracker.cobraTime = 0;
      tracker.cobraPeakAlpha = 0;

      // The defining trait of a Cobra is that the *flight path* stays level
      // while the nose swings up — the aircraft keeps travelling the way it was
      // going. A loop also passes through high alpha, so without these checks
      // the Cobra fires mid-loop, resets the arc, and the loop is never seen.
      const looksLikeCobra =
        held > 0.3
        && peak > COBRA_ALPHA
        && arcTravelled < Math.PI * 0.85
        && stayedLevel
        // And it has to be a *manoeuvre*, not a departure that happened to pass
        // through the same alpha with the aircraft out of control.
        && snapshot.spinSeverity < 0.35;

      if (looksLikeCobra) {
        // Not scored yet: a Cobra is only a Cobra once the nose comes back down
        // and the aircraft flies away. If the pull simply continues, this same
        // high-alpha phase was the first quarter of a loop.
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
        this.pendingCobra = null;
      } else if (cobraRecovered(snapshot) && this.cooldown === 0) {
        const { peak, bled } = this.pendingCobra;
        this.pendingCobra = null;
        this.resetArcs(snapshot);
        return this.emit(snapshot, {
          id: "cobra",
          name: "Pugachev's Cobra",
          flavour: `Held ${Math.round((peak * 180) / Math.PI)}° alpha and bled ${Math.round(bled)} m/s`,
          base: 500,
          quality: Math.min(1, (peak - COBRA_ALPHA) / 0.5 + 0.5),
          recovery: 1,
          energy: Math.min(1, bled / 90)
        });
      }
    }

    return this.updateHighAlphaPass(snapshot, dt);
  }

  /**
   * The high-alpha pass: deep, deliberate, short of a Cobra, and *completed*.
   *
   * Scored on exit from the excursion rather than while it is happening, for
   * exactly the reason the Cobra is. Reported live, a sustained loop — which
   * spends its whole second half in the mid-forties of alpha — fires this every
   * time the cooldown expires, and the player is told they flew nine high-alpha
   * passes when they flew one loop. The same two tests that separate a Cobra
   * from a loop separate this from one: the pitch arc has to stay short of a
   * half-circle, and the flight path has to stay roughly where it was.
   */
  private updateHighAlphaPass(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number
  ): StuntEvent | null {
    const tracker = this.tracker;
    const magnitude = Math.abs(snapshot.alpha);
    const pathAngle = Math.abs(snapshot.flightPathAngle);

    if (magnitude > HIGH_ALPHA) {
      if (tracker.passTime === 0) {
        tracker.passEntryArc = tracker.pitchArc;
        tracker.passMaxPathAngle = 0;
        tracker.passPeakDivergence = 0;
        tracker.passPeakAlpha = 0;
      }
      tracker.passTime += dt;
      tracker.passPeakAlpha = Math.max(tracker.passPeakAlpha, magnitude);
      tracker.passMaxPathAngle = Math.max(tracker.passMaxPathAngle, pathAngle);
      tracker.passPeakDivergence = Math.max(
        tracker.passPeakDivergence,
        snapshot.flightPathDivergence
      );
      return null;
    }

    const held = tracker.passTime;
    const peak = tracker.passPeakAlpha;
    const divergence = tracker.passPeakDivergence;
    const arcTravelled = Math.abs(tracker.pitchArc - tracker.passEntryArc);
    const stayedLevel = tracker.passMaxPathAngle < 0.6;
    tracker.passTime = 0;
    tracker.passPeakAlpha = 0;
    tracker.passPeakDivergence = 0;

    if (
      held > 0.4
      && peak > HIGH_ALPHA
      // A Cobra is its own, better-paid manoeuvre and is handled above.
      && peak < COBRA_ALPHA
      && arcTravelled < Math.PI * 0.85
      && stayedLevel
      && divergence > 0.55
      && snapshot.spinSeverity < 0.25
      && this.cooldown === 0
    ) {
      return this.emit(snapshot, {
        id: "high-alpha-pass",
        name: "High-Alpha Pass",
        flavour: `Nose ${Math.round((divergence * 180) / Math.PI)}° off the flight path, still flying`,
        base: 220,
        quality: Math.min(1, divergence / 1.1),
        recovery: 0,
        energy: 0.6
      });
    }
    return null;
  }

  /**
   * High-alpha yaw, and the post-stall reversal it can become.
   *
   * The mechanism the F-22's rudders and nozzles exist for: pointing the nose in
   * yaw with the wing separated, where the flaperons have long since stopped
   * working. Distinguished from a spin by being *controlled* — the rotation is
   * bounded, the aircraft is not descending out of the sky, and it stops when
   * the pedal is released.
   */
  private updateHighAlphaYaw(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number
  ): StuntEvent | null {
    const tracker = this.tracker;
    const yawing =
      Math.abs(snapshot.alpha) > HIGH_ALPHA
      && Math.abs(snapshot.yawRate) > 0.35
      && snapshot.spinSeverity < 0.4
      && snapshot.tumbleSeverity < 0.4;

    if (!yawing) {
      if (tracker.highAlphaYawTime > 0.8 && this.cooldown === 0) {
        const swept = Math.abs(angleDelta(snapshot.heading, tracker.highAlphaYawStartHeading));
        const held = tracker.highAlphaYawTime;
        tracker.highAlphaYawTime = 0;
        // A reversal is a high-alpha yaw that turned the aircraft most of the
        // way round — the Herbst-style manoeuvre — and it only counts if the
        // measured heading change is actually there.
        if (swept > Math.PI * 0.55) {
          return this.emit(snapshot, {
            id: "post-stall-reversal",
            name: "Post-Stall Reversal",
            flavour: `Swung ${Math.round((swept * 180) / Math.PI)}° of heading with the wing stalled`,
            base: 620,
            quality: Math.min(1, swept / Math.PI),
            recovery: 0,
            energy: 0.7
          });
        }
        if (swept > 0.5) {
          return this.emit(snapshot, {
            id: "high-alpha-yaw",
            name: "High-Alpha Yaw",
            flavour: `Pointed the nose ${Math.round((swept * 180) / Math.PI)}° on rudder and vectoring alone`,
            base: 300,
            quality: Math.min(1, held / 2.5),
            recovery: 0,
            energy: 0.6
          });
        }
      }
      tracker.highAlphaYawTime = 0;
      return null;
    }

    if (tracker.highAlphaYawTime === 0) {
      tracker.highAlphaYawStartHeading = snapshot.heading;
    }
    tracker.highAlphaYawTime += dt;
    return null;
  }

  // ── Turning ────────────────────────────────────────────────────────────────

  /**
   * The Tactical Break, named from what the aircraft did rather than from B.
   *
   * `breakDemand` is already "B *and* a manoeuvre demand", but that is still an
   * input. The gate below adds the measured part: the aircraft has to actually
   * be pulling and actually be repositioning. Pressing B in cruise produces
   * nothing, which is the point.
   */
  private updateBreak(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number
  ): StuntEvent | null {
    const tracker = this.tracker;
    const breaking =
      snapshot.breakDemand > 0.25
      && snapshot.loadFactor > 3
      && Math.abs(snapshot.bank) > 0.6
      && snapshot.spinSeverity < 0.3;

    if (breaking) {
      if (tracker.breakTime === 0) {
        tracker.breakStartHeading = snapshot.heading;
        tracker.breakStartSpeed = snapshot.airspeed;
        tracker.breakStartAltitude = snapshot.altitudeMSL;
        tracker.breakPeakLoad = 0;
      }
      tracker.breakTime += dt;
      tracker.breakPeakLoad = Math.max(tracker.breakPeakLoad, snapshot.loadFactor);
      return null;
    }

    if (tracker.breakTime > 1.2 && this.cooldown === 0) {
      const swept = Math.abs(angleDelta(snapshot.heading, tracker.breakStartHeading));
      const bled = tracker.breakStartSpeed - snapshot.airspeed;
      const climbed = snapshot.altitudeMSL - tracker.breakStartAltitude;
      const peak = tracker.breakPeakLoad;
      tracker.breakTime = 0;

      if (swept < 0.6) return null;

      const vertical = Math.abs(climbed) > 250;
      const id = vertical
        ? climbed > 0 ? "climbing-break" : "descending-break"
        : peak > 6.5 ? "high-g-break" : "break-turn";
      const name = vertical
        ? climbed > 0 ? "Climbing Break" : "Descending Break"
        : peak > 6.5 ? "High-G Break" : "Break Turn";

      this.resetArcs(snapshot);
      return this.emit(snapshot, {
        id,
        name,
        flavour: `${Math.round((swept * 180) / Math.PI)}° of heading at ${peak.toFixed(1)} g, ${Math.round(bled)} m/s spent`,
        base: 380,
        quality: Math.min(1, peak / 8),
        recovery: 0,
        // A good break spends energy to reposition. Spending it and getting no
        // heading change is a bad break, and the ratio says so.
        energy: Math.min(1, swept / Math.max(0.4, bled / 60))
      });
    }
    tracker.breakTime = 0;
    return null;
  }

  /**
   * Sustained coordinated turns: the foundational manoeuvre.
   *
   * Named on completion rather than continuously, and only for turns the pilot
   * clearly meant — a quarter turn of heading correction is not a manoeuvre.
   */
  private updateTurn(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number,
    level: boolean
  ): StuntEvent | null {
    const tracker = this.tracker;
    const turning =
      Math.abs(snapshot.bank) > 0.45
      && snapshot.loadFactor > 1.3
      && Math.abs(snapshot.beta) < 0.2
      && snapshot.spinSeverity < 0.2
      && snapshot.separation < 0.6;

    if (turning) {
      if (tracker.turnTime === 0) tracker.arcStartHeading = snapshot.heading;
      tracker.turnTime += dt;
      return null;
    }

    if (tracker.turnTime > 2.5 && this.cooldown === 0 && level) {
      const swept = Math.abs(angleDelta(snapshot.heading, tracker.arcStartHeading));
      const peak = tracker.peakLoad;
      const bank = tracker.peakBank;
      const held = tracker.turnTime;
      tracker.turnTime = 0;
      if (swept < Math.PI * 0.5) return null;

      const id = peak > 6 ? "high-g-turn" : bank > 1.1 ? "steep-turn" : "coordinated-turn";
      const name = peak > 6 ? "High-G Turn" : bank > 1.1 ? "Steep Turn" : "Coordinated Turn";
      this.resetArcs(snapshot);
      return this.emit(snapshot, {
        id,
        name,
        flavour: `${Math.round((swept * 180) / Math.PI)}° round at ${Math.round((bank * 180) / Math.PI)}° of bank, ${peak.toFixed(1)} g`,
        base: peak > 6 ? 240 : 140,
        quality: Math.min(1, held / 8),
        recovery: 0,
        // Altitude held through the turn is the mark of a well-flown one.
        energy: 1 - Math.min(1, Math.abs(snapshot.altitudeTrend) / 60)
      });
    }
    tracker.turnTime = 0;
    return null;
  }

  // ── Attitude holds ─────────────────────────────────────────────────────────

  private updateAttitudeHolds(
    snapshot: Readonly<ManeuverStateSnapshot>,
    dt: number
  ): StuntEvent | null {
    const tracker = this.tracker;

    if (snapshot.knifeEdge) {
      tracker.knifeEdgeTime += dt;
      if (tracker.knifeEdgeTime > 1.6 && this.cooldown === 0) {
        tracker.knifeEdgeTime = 0;
        return this.emit(snapshot, {
          id: "knife-edge",
          name: "Knife Edge",
          flavour: "Flying on the wing, holding it steady",
          base: 300,
          quality: 0.8,
          recovery: 0,
          energy: 0.6
        });
      }
    } else {
      tracker.knifeEdgeTime = 0;
    }

    if (!snapshot.upright && Math.abs(snapshot.bank) > Math.PI * 0.75) {
      tracker.invertedTime += dt;
      if (tracker.invertedTime > 2.5 && this.cooldown === 0) {
        tracker.invertedTime = 0;
        return this.emit(snapshot, {
          id: "inverted",
          name: "Inverted Cruise",
          flavour: "Upside down and completely relaxed about it",
          base: 250,
          quality: 0.8,
          recovery: 0,
          energy: 0.6
        });
      }
    } else {
      tracker.invertedTime = 0;
    }

    // ── Tailslide ────────────────────────────────────────────────────────
    // Pointed near-vertical with almost no airspeed left. The one manoeuvre
    // defined by the *absence* of energy.
    if (
      snapshot.pitchAttitude > 1.15
      && snapshot.airspeed < 45
      && snapshot.verticalSpeed < 5
      && this.cooldown === 0
    ) {
      return this.emit(snapshot, {
        id: "tailslide",
        name: "Tailslide",
        flavour: `Stopped dead pointing at the sky — ${Math.round(snapshot.airspeed)} m/s`,
        base: 560,
        quality: 1 - Math.min(1, snapshot.airspeed / 45),
        recovery: 0,
        energy: 1
      });
    }
    return null;
  }

  // ── Rolling and looping ────────────────────────────────────────────────────

  private updateRolls(snapshot: Readonly<ManeuverStateSnapshot>): StuntEvent | null {
    const tracker = this.tracker;
    if (Math.abs(tracker.rollArc) < FULL_TURN || this.cooldown !== 0) return null;

    const turns = Math.floor(Math.abs(tracker.rollArc) / FULL_TURN);
    const peakLoad = tracker.peakLoad;
    const climbed = snapshot.altitudeMSL - tracker.arcStartAltitude;
    tracker.rollArc = 0;

    // A roll flown at load is a different manoeuvre from one flown unloaded, and
    // a roll flown round the velocity vector is different again. Both are read
    // from what the trajectory did, not from which keys were down.
    if (snapshot.pitchAttitude > 1.05 || tracker.arcStartAltitude + 400 < snapshot.altitudeMSL) {
      return this.emit(snapshot, {
        id: "vertical-roll",
        name: "Vertical Roll",
        flavour: `Rolled ${turns > 1 ? `${turns} times ` : ""}going up, ${Math.round(climbed)} m gained`,
        base: 380,
        quality: 0.9,
        recovery: 0,
        energy: 0.7
      });
    }
    if (peakLoad > 3.2) {
      return this.emit(snapshot, {
        id: "loaded-roll",
        name: turns > 1 ? `${turns}× Rolling Pull` : "Rolling Pull",
        flavour: `Rolled all the way round while pulling ${peakLoad.toFixed(1)} g`,
        base: 340 * turns,
        quality: Math.min(1, peakLoad / 7),
        recovery: 0,
        energy: 0.7
      });
    }
    // A barrel roll displaces the aircraft while rolling: the heading wanders
    // and the altitude comes back. An aileron roll does neither.
    const headingWander = Math.abs(angleDelta(snapshot.heading, tracker.arcStartHeading));
    if (headingWander > 0.35 && Math.abs(climbed) < 400 && peakLoad > 1.8) {
      return this.emit(snapshot, {
        id: "barrel-roll",
        name: "Barrel Roll",
        flavour: "Rolled around the flight path and came out where you started",
        base: 320,
        quality: 0.9,
        recovery: 0,
        energy: 0.8
      });
    }
    return this.emit(snapshot, {
      id: turns > 1 ? "multi-roll" : "roll",
      name: turns > 1 ? `${turns}× Aileron Roll` : "Aileron Roll",
      flavour: turns > 1 ? "Chained the rolls together" : "Clean full rotation",
      base: 200 * turns,
      quality: 0.85,
      recovery: 0,
      energy: 0.7
    });
  }

  private updateLoops(
    snapshot: Readonly<ManeuverStateSnapshot>,
    level: boolean
  ): StuntEvent | null {
    const tracker = this.tracker;
    const pitchArc = Math.abs(tracker.pitchArc);

    if (pitchArc >= FULL_TURN * 0.94 && this.cooldown === 0) {
      const climbed = snapshot.altitudeMSL - tracker.arcStartAltitude;
      const inside = tracker.pitchArc > 0;
      this.resetArcs(snapshot);
      return this.emit(snapshot, {
        id: "loop",
        name: inside ? "Inside Loop" : "Outside Loop",
        flavour: `Full circle, back within ${Math.abs(Math.round(climbed))} m of where you started`,
        base: inside ? 400 : 650,
        quality: 1 - Math.min(1, Math.abs(climbed) / 600),
        recovery: 0,
        energy: 0.7
      });
    }

    // A half loop that reverses heading is an Immelmann (up) or Split-S (down).
    if (pitchArc >= Math.PI * 0.92 && level && this.cooldown === 0) {
      const climbed = snapshot.altitudeMSL - tracker.arcStartAltitude;
      const headingChange = Math.abs(angleDelta(snapshot.heading, tracker.arcStartHeading));
      if (headingChange > Math.PI * 0.6) {
        this.resetArcs(snapshot);
        return climbed > 60
          ? this.emit(snapshot, {
            id: "immelmann",
            name: "Immelmann Turn",
            flavour: `Half loop up, rolled out ${Math.round(climbed)} m higher`,
            base: 450,
            quality: 0.9,
            recovery: 0,
            energy: 0.8
          })
          : this.emit(snapshot, {
            id: "split-s",
            name: "Split-S",
            flavour: "Half loop down, heading reversed",
            base: 420,
            quality: 0.9,
            recovery: 0,
            energy: 0.8
          });
      }

      // A vertical reversal with almost no speed left is a hammerhead: the
      // aircraft pivots at the top rather than flying round.
      if (snapshot.airspeed < 70 && climbed > 150) {
        this.resetArcs(snapshot);
        return this.emit(snapshot, {
          id: "hammerhead",
          name: "Hammerhead",
          flavour: `Pivoted at the top with ${Math.round(snapshot.airspeed)} m/s in hand`,
          base: 520,
          quality: 1 - Math.min(1, snapshot.airspeed / 70),
          recovery: 0,
          energy: 1
        });
      }
    }
    return null;
  }

  /** Once level and steady again, start a fresh arc. */
  private settle(snapshot: Readonly<ManeuverStateSnapshot>): null {
    if (
      isLevel(snapshot)
      && Math.abs(snapshot.pitchRate) < 0.15
      && Math.abs(snapshot.rollRate) < 0.15
      && this.tracker.turnTime === 0
      && this.tracker.breakTime === 0
    ) {
      this.resetArcs(snapshot);
    }
    return null;
  }

  private resetArcs(snapshot: Readonly<ManeuverStateSnapshot>): void {
    const tracker = this.tracker;
    tracker.pitchArc = 0;
    tracker.rollArc = 0;
    tracker.arcStartHeading = snapshot.heading;
    tracker.arcStartAltitude = snapshot.altitudeMSL;
    tracker.arcStartSpeed = snapshot.airspeed;
    tracker.peakLoad = 0;
    tracker.peakAlpha = 0;
    tracker.peakBank = 0;
  }

  /**
   * Score and emit.
   *
   * ## The scoring model
   *
   * ```
   *   points = base × execution × regime × recovery × energy
   * ```
   *
   * Each factor is a real measurement of the flight that just happened, and
   * none of them is "did the player hold Shift". Direct Law carries a difficulty
   * weight because the pilot did work the computer would otherwise have done —
   * but a Break turn in protected avionics still scores, and a well-flown
   * assisted roll still scores, because the alternative is a game where
   * two-thirds of the aircraft's repertoire is worth nothing.
   */
  private emit(
    snapshot: Readonly<ManeuverStateSnapshot>,
    maneuver: {
      id: string;
      name: string;
      flavour: string;
      base: number;
      /** 0..1 how well it was flown. */
      quality: number;
      /** 0..1 recovery credit; 0 for manoeuvres with nothing to recover from. */
      recovery: number;
      /** 0..1 energy management credit. */
      energy: number;
    }
  ): StuntEvent {
    this.cooldown = 1.4;
    const regime = snapshot.context.regime;
    const quality = clamp01(maneuver.quality);
    const energy = clamp01(maneuver.energy);
    const recovery = clamp01(maneuver.recovery);

    const points = Math.round(
      maneuver.base
      * (0.55 + 0.45 * quality)
      * REGIME_MULTIPLIER[regime]
      * (1 + 0.6 * recovery)
      * (0.8 + 0.2 * energy)
    );

    this.totalPoints += points;
    return {
      id: maneuver.id,
      name: maneuver.name,
      flavour: maneuver.flavour,
      points,
      regime,
      source: snapshot.context.source
    };
  }
}

function createTracker(): Tracker {
  return {
    pitchArc: 0,
    rollArc: 0,
    arcStartHeading: 0,
    arcStartAltitude: 0,
    arcStartSpeed: 0,
    peakLoad: 0,
    peakAlpha: 0,
    peakBank: 0,
    knifeEdgeTime: 0,
    invertedTime: 0,
    cobraTime: 0,
    cobraPeakAlpha: 0,
    cobraEntrySpeed: 0,
    cobraEntryArc: 0,
    cobraMaxPathAngle: 0,
    passTime: 0,
    passPeakAlpha: 0,
    passPeakDivergence: 0,
    passEntryArc: 0,
    passMaxPathAngle: 0,
    breakTime: 0,
    breakStartHeading: 0,
    breakStartSpeed: 0,
    breakStartAltitude: 0,
    breakPeakLoad: 0,
    turnTime: 0,
    spinTime: 0,
    spinStartAltitude: 0,
    spinPeak: 0,
    spinDirection: 0,
    spinConfirmed: false,
    departureTime: 0,
    departurePeak: 0,
    highAlphaYawTime: 0,
    highAlphaYawStartHeading: 0,
    fallingLeafTime: 0,
    fallingLeafSign: 0,
    fallingLeafReversals: 0
  };
}

/** Wings roughly level and the nose near the horizon. */
function isLevel(snapshot: Readonly<ManeuverStateSnapshot>): boolean {
  return (
    snapshot.upright
    && Math.abs(snapshot.bank) < 0.64
    && Math.abs(snapshot.pitchAttitude) < 0.36
  );
}

/**
 * Has the aircraft flown away cleanly from the high-alpha excursion?
 *
 * Deliberately *not* "is it level". A Cobra flown well ends with the wing
 * reattached, the rotation stopped and the aircraft under control — quite often
 * in a healthy climb, because the pull traded a lot of speed for a nose-high
 * flight path. Requiring the nose back inside 20° of the horizon threw away
 * correctly flown Cobras that recovered into a 25° climb.
 *
 * What defines the recovery is the wing: attached flow, rotation arrested, right
 * way up. Attitude is the pilot's business.
 */
function cobraRecovered(snapshot: Readonly<ManeuverStateSnapshot>): boolean {
  return (
    snapshot.upright
    && Math.abs(snapshot.bank) < 0.64
    && Math.abs(snapshot.alpha) < 0.35
    && Math.abs(snapshot.pitchRate) < 0.9
  );
}

/** Shortest signed difference between two angles. */
function angleDelta(a: number, b: number): number {
  let delta = (a - b) % FULL_TURN;
  if (delta > Math.PI) delta -= FULL_TURN;
  if (delta < -Math.PI) delta += FULL_TURN;
  return delta;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
