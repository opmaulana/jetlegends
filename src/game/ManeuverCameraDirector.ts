import * as THREE from "three";
import type { ManeuverStateSnapshot } from "../aircraft/ManeuverState";

/**
 * Decides how the shot should be framed, from what the aircraft is doing.
 *
 * ## Why the camera needs its own director
 *
 * Improving the physics is only half of making the aircraft *readable*. A fast
 * roll welded to the airframe spins the whole world and the player loses the
 * horizon; a Cobra shot from directly astern hides the one thing that makes it a
 * Cobra, which is that the nose and the flight path have come apart; a spin
 * filmed from a rigidly attached camera looks like the world rotating rather
 * than the aeroplane. In each case the manoeuvre happened correctly and the
 * player could not see it.
 *
 * ## The rule
 *
 * **This never reads an input.** It is handed the same `ManeuverStateSnapshot`
 * the detector and the tutorial see, and everything it produces is a continuous
 * function of measured motion. Pressing B does not give you the Break camera;
 * *breaking* does. Holding Shift and right rudder does not give you the spin
 * camera; a spin does. If the inputs are held and nothing develops, the camera
 * stays exactly where it was — which is both correct and, when it happens, quite
 * informative.
 *
 * ## Everything is a blend, nothing is a mode
 *
 * There is no `SPIN_CAMERA` state to enter and leave. Every output below is a
 * weighted sum of continuous severities, so the camera arrives as the manoeuvre
 * develops and leaves as it decays, and there is no frame on which it snaps.
 * `CameraController` remains the execution layer: it takes these targets and
 * springs toward them at its own rates, so this file has no opinion about
 * smoothing.
 */

export interface ManeuverCameraState {
  /** Multiplier on the chase distance, 1 = the mode's own framing. */
  distanceScale: number;
  /** Degrees to add to the mode's field of view. */
  fovOffset: number;
  /**
   * Lateral framing offset, in spans. Positive puts the camera to the right of
   * the aircraft, which shows the world it is turning *into* on a left turn.
   */
  lateralOffset: number;
  /** Vertical framing offset, in spans. */
  verticalOffset: number;
  /**
   * How far ahead of the aircraft the camera looks, in spans, along the
   * *velocity* vector rather than the nose.
   *
   * The distinction is the whole of the high-alpha shot. At low alpha the two
   * are the same direction and this reads as ordinary turn lead; at 60° alpha
   * they diverge by a right angle, and leading the velocity vector is what puts
   * both the nose and the flight path in frame at once.
   */
  velocityLead: number;
  /** Turn lead, in spans, in the direction the nose is sweeping. */
  turnLead: number;
  /**
   * 0..1 how much of the camera's attitude reference is pinned to the world
   * rather than to the airframe.
   *
   * At 0 the camera rides the aeroplane. At 1 it holds the horizon and the
   * aircraft visibly rotates inside the frame — which is the only way a spin or
   * a tumble is legible at all.
   */
  worldStabilisation: number;
  /** 0..1 share of the aircraft's roll the camera adopts. */
  rollFollow: number;
  /** Multiplier on how fast the camera's attitude reference tracks the airframe. */
  trackRateScale: number;
  /** Multiplier on the allowed attitude lag. */
  lagScale: number;
}

export function createManeuverCameraState(): ManeuverCameraState {
  return {
    distanceScale: 1,
    fovOffset: 0,
    lateralOffset: 0,
    verticalOffset: 0,
    velocityLead: 0,
    turnLead: 0,
    worldStabilisation: 0,
    rollFollow: 1,
    trackRateScale: 1,
    lagScale: 1
  };
}

/**
 * Terrain proximity below which cinematic widening is progressively given back.
 *
 * A camera that pulls out to four spans and lags half a second is wonderful at
 * 20,000 ft and unusable at 200 ft, where it puts the shot inside the hillside
 * behind the aircraft and hides the one thing the player needs to see. Terrain
 * clearance is authoritative over every cinematic term below.
 */
const LOW_LEVEL_AGL = 220;
const CLEAR_AGL = 900;

export class ManeuverCameraDirector {
  private readonly target = createManeuverCameraState();
  private readonly smoothed = createManeuverCameraState();

  /** The framing the camera should be moving toward. */
  get state(): Readonly<ManeuverCameraState> {
    return this.smoothed;
  }

  reset(): void {
    Object.assign(this.target, createManeuverCameraState());
    Object.assign(this.smoothed, createManeuverCameraState());
  }

  update(snapshot: Readonly<ManeuverStateSnapshot>, dt: number): Readonly<ManeuverCameraState> {
    const target = this.target;
    Object.assign(target, createManeuverCameraState());

    // ── How much cinematic licence the terrain allows ────────────────────
    // Computed first, because it scales almost everything below. This is a
    // constraint, not a preference: at low level the shot tightens up whatever
    // the aircraft is doing.
    const room = Number.isFinite(snapshot.altitudeAGL)
      ? THREE.MathUtils.smoothstep(snapshot.altitudeAGL, LOW_LEVEL_AGL, CLEAR_AGL)
      : 1;

    // ── Ordinary turns ───────────────────────────────────────────────────
    // Subtle and deliberately undramatic. The job here is only to make the
    // heading change legible: look a little into the turn, and sit a little
    // outside it so more of the world the aircraft is turning toward is in
    // frame. Driven by the *measured* turn — bank plus load — so a manually
    // flown bank-and-pull gets exactly the same treatment as A/D.
    const turning =
      THREE.MathUtils.smoothstep(Math.abs(snapshot.bank), 0.25, 1.0)
      * THREE.MathUtils.smoothstep(snapshot.loadFactor, 1.3, 3.0);
    const turnSign = Math.sign(snapshot.bank) || 1;
    target.turnLead += turning * 0.85;
    // Offset *opposite* the turn: banking right, the camera drifts left, which
    // opens up the right-hand side of frame where the aircraft is going.
    target.lateralOffset -= turnSign * turning * 0.35;

    // ── Tactical Break ───────────────────────────────────────────────────
    // Measured, not commanded. `breakDemand` alone is still an input; requiring
    // real load and real bank alongside it is what stops the camera from going
    // cinematic because a key is down and nothing is happening.
    const breaking =
      THREE.MathUtils.smoothstep(snapshot.loadFactor, 4.0, 7.5)
      * THREE.MathUtils.smoothstep(Math.abs(snapshot.bank), 0.6, 1.2);
    target.distanceScale += breaking * 0.28 * room;
    target.fovOffset += breaking * 7 * room;
    target.turnLead += breaking * 1.1 * room;
    target.lagScale += breaking * 0.6 * room;

    // ── Roll ─────────────────────────────────────────────────────────────
    // The camera must not mirror a 200°/s roll. Give the horizon back to the
    // world as the rate climbs, so the *aeroplane* is seen rotating rather than
    // the world spinning around a static aeroplane.
    const rolling = THREE.MathUtils.smoothstep(Math.abs(snapshot.rollRate), 1.2, 5.0);
    target.rollFollow = 1 - rolling * 0.85;
    target.worldStabilisation = Math.max(target.worldStabilisation, rolling * 0.6);
    target.trackRateScale *= 1 - rolling * 0.45;
    target.lagScale += rolling * 0.8;

    // ── High alpha: show the nose *and* the flight path ──────────────────
    // The single most important shot in the game, and the one a chase camera
    // gets wrong by default. What makes a Cobra worth watching is that the nose
    // and the velocity vector have come apart; sitting directly behind the nose
    // hides exactly that. So the framing widens, steps off the centreline, and
    // leads the *velocity* vector rather than the nose.
    const divergence = THREE.MathUtils.smoothstep(snapshot.flightPathDivergence, 0.35, 1.2);
    target.distanceScale += divergence * 0.45 * room;
    target.fovOffset += divergence * 9 * room;
    target.velocityLead += divergence * 1.6;
    target.lateralOffset += divergence * 0.5 * room;
    target.verticalOffset += divergence * 0.28 * room;
    target.worldStabilisation = Math.max(target.worldStabilisation, divergence * 0.45);

    // ── Yaw-dominant post-stall flying ───────────────────────────────────
    // The nose is being pointed sideways with the wing stalled. Following the
    // nose heading rigidly makes that invisible — the aircraft appears still and
    // the world swings — so the camera holds more world reference and opens up
    // laterally.
    const yawing =
      THREE.MathUtils.smoothstep(Math.abs(snapshot.yawRate), 0.35, 1.5)
      * THREE.MathUtils.smoothstep(snapshot.separation, 0.3, 0.9);
    target.lateralOffset += Math.sign(snapshot.yawRate) * yawing * 0.55 * room;
    target.worldStabilisation = Math.max(target.worldStabilisation, yawing * 0.7);
    target.trackRateScale *= 1 - yawing * 0.4;

    // ── Spin ─────────────────────────────────────────────────────────────
    // Not "cancel the rotation" — the rotation *is* the subject. Hold enough of
    // the world that the horizon and the terrain rotate behind a visibly
    // spinning aeroplane, and pull back far enough to keep the whole thing in
    // frame. There is no cinematic orbit here and no predetermined path; the
    // shot is a continuous function of how hard the aircraft is actually
    // rotating.
    const spin = snapshot.spinSeverity;
    target.worldStabilisation = Math.max(
      target.worldStabilisation,
      spin * THREE.MathUtils.lerp(0.7, 0.95, THREE.MathUtils.smoothstep(snapshot.rateMagnitude, 1, 5))
    );
    target.distanceScale += spin * 0.7 * room;
    target.fovOffset += spin * 11 * room;
    target.rollFollow = Math.min(target.rollFollow, 1 - spin * 0.9);
    target.trackRateScale *= 1 - spin * 0.55;
    target.verticalOffset += spin * 0.3 * room;

    // ── Tumble ───────────────────────────────────────────────────────────
    // Chaotic rotation on every axis. Distance grows with the rate magnitude so
    // the aircraft stays in frame, and the world reference goes almost fully on,
    // because there is no meaningful airframe reference left to use.
    const tumble = snapshot.tumbleSeverity
      * THREE.MathUtils.smoothstep(snapshot.rateMagnitude, 1.5, 6);
    target.worldStabilisation = Math.max(target.worldStabilisation, tumble * 0.95);
    target.distanceScale += tumble * 1.0 * room;
    target.fovOffset += tumble * 13 * room;
    target.trackRateScale *= 1 - tumble * 0.6;
    target.rollFollow = Math.min(target.rollFollow, 1 - tumble);

    // ── Knife-edge and inverted ──────────────────────────────────────────
    // A little side framing so the wings-vertical attitude is obvious, and
    // enough world reference when inverted that the player can tell.
    if (snapshot.knifeEdge) {
      target.lateralOffset += 0.45 * room;
      target.worldStabilisation = Math.max(target.worldStabilisation, 0.35);
    }
    if (!snapshot.upright) {
      target.worldStabilisation = Math.max(target.worldStabilisation, 0.3);
    }

    // ── Vertical and near-zero-speed flying ──────────────────────────────
    // A hammerhead or tailslide is a pivot at almost no airspeed, and it reads
    // only if the shot is wide enough to show the aircraft stop and reverse.
    const vertical = THREE.MathUtils.smoothstep(Math.abs(snapshot.pitchAttitude), 1.0, 1.4);
    target.velocityLead += vertical * 0.8;
    const stopped = vertical * (1 - THREE.MathUtils.smoothstep(snapshot.airspeed, 40, 110));
    target.distanceScale += stopped * 0.5 * room;
    target.worldStabilisation = Math.max(target.worldStabilisation, stopped * 0.6);

    // There is deliberately no buffet term here.
    //
    // This director used to derive one from separated flow and load factor and
    // hand it to the camera as vibration. That answered the wrong question:
    // this class decides *how a manoeuvre should be filmed*, not how violently
    // the viewer should be shaken. Every output below is a composition
    // decision — where to stand, how wide to be, how much horizon to keep — and
    // the airframe's own motion supplies the drama.
    //
    // Aerodynamic buffet is still real and still worth communicating; sound and
    // (later) haptics are where it belongs. See `CameraController.addShake`.

    // ── Terrain has the final word ───────────────────────────────────────
    // Applied last and to the finished numbers, so no manoeuvre term above can
    // negotiate its way past it. At the bottom of the range the camera is back
    // to its ordinary framing however spectacular the manoeuvre is.
    target.distanceScale = 1 + (target.distanceScale - 1) * room;
    target.fovOffset *= room;
    target.lateralOffset *= room;
    target.verticalOffset *= room;
    target.velocityLead *= THREE.MathUtils.lerp(0.35, 1, room);
    target.turnLead *= THREE.MathUtils.lerp(0.5, 1, room);
    target.lagScale = 1 + (target.lagScale - 1) * room;

    // Bounds, so no combination of severities can produce an absurd shot.
    target.distanceScale = THREE.MathUtils.clamp(target.distanceScale, 0.8, 2.6);
    // Bounded to a few degrees, not twenty-six. The camera should *breathe*, not
    // zoom: a large FOV swing is read as the shot changing rather than the
    // aeroplane manoeuvring, and combined with the speed term it could put the
    // total range past 30°. See `CameraController` for the single band it all
    // has to land inside.
    target.fovOffset = THREE.MathUtils.clamp(target.fovOffset, -3, 9);
    target.lateralOffset = THREE.MathUtils.clamp(target.lateralOffset, -1.2, 1.2);
    target.verticalOffset = THREE.MathUtils.clamp(target.verticalOffset, -0.8, 0.9);
    target.velocityLead = THREE.MathUtils.clamp(target.velocityLead, 0, 2.4);
    target.turnLead = THREE.MathUtils.clamp(target.turnLead, 0, 2.2);
    target.worldStabilisation = THREE.MathUtils.clamp(target.worldStabilisation, 0, 1);
    target.rollFollow = THREE.MathUtils.clamp(target.rollFollow, 0, 1);
    target.trackRateScale = THREE.MathUtils.clamp(target.trackRateScale, 0.2, 1.4);
    target.lagScale = THREE.MathUtils.clamp(target.lagScale, 1, 3.2);

    this.blend(dt);
    return this.smoothed;
  }

  /**
   * Ease toward the target framing.
   *
   * Asymmetric, and that asymmetry is the whole of requirement "recovery is
   * smooth, not abrupt". Widening arrives reasonably quickly, because the
   * manoeuvre is already under way by the time the severities rise; coming back
   * is deliberately slower, so the camera does not snap home the instant a
   * detector's number crosses back over a threshold. The player sees the shot
   * settle, not switch.
   */
  private blend(dt: number): void {
    if (!(dt > 0)) return;
    const out = this.smoothed as unknown as Record<string, number>;
    const target = this.target as unknown as Record<string, number>;
    for (const key of Object.keys(target)) {
      const from = out[key];
      const to = target[key];
      // Distance, FOV and framing all read as "the shot changing" rather than
      // "the aeroplane moving", so they are the slowest channels of all.
      //
      // Slow enough to be measured in *seconds*, not tenths. These were 2.6 and
      // 1.4, which is a ~0.4 s time constant — fine when the inputs move at
      // Normal-Law speed, and not fine at all under Direct Law, where bank,
      // load, roll rate and separation can each swing through their whole range
      // several times a second. The framing then chased them, and a shot that
      // re-frames three times a second is indistinguishable from an unstable one.
      //
      // Direct Law is meant to make the *aircraft* uncontrollable. The camera is
      // how the player reads what the aeroplane is doing, so it has to stay
      // legible precisely when the flying does not. It may take a second or two
      // to arrive at a new framing; it may never be hurried.
      const rate = to > from ? 0.85 : 0.55;
      out[key] = from + (to - from) * (1 - Math.exp(-rate * dt));
    }
  }
}
