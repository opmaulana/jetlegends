import * as THREE from "three";
import type { Aircraft } from "../aircraft/Aircraft";
import { rebaseRenderPosition, renderFrameRotation } from "./FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";
import { CriticalDamper, approachFactor } from "../utils/smoothing";
import {
  createManeuverCameraState,
  type ManeuverCameraState
} from "./ManeuverCameraDirector";

/** Never let the camera get closer than this to the ground. */
const GROUND_CLEARANCE = 4;

export type CameraMode = "Chase" | "Cinematic" | "Cockpit" | "Orbit";

const MODES: CameraMode[] = ["Chase", "Cinematic", "Cockpit", "Orbit"];

/**
 * Rotation that turns the aircraft's frame (nose down +Z) into a camera frame
 * (looking down -Z). Needed for any view rigidly attached to the airframe.
 */
const NOSE_TO_CAMERA = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);

/**
 * Follows the aircraft with a soft, cinematic hand.
 *
 * ## The camera is part of the control feel
 *
 * A fighter can roll at 200°/s. Welded to that, the chase camera makes the
 * whole world spin, and the player loses the horizon exactly when they most
 * need it — low, fast, close to terrain. The instinct is to slow the aircraft
 * down. That is the wrong fix: the agility is the point, and it is the *camera*
 * that is failing to communicate it.
 *
 * So the camera and the airframe are deliberately decoupled:
 *
 *  - The chase offset is built from a **smoothed** copy of the aircraft's
 *    attitude, not the instantaneous one, so a fast rotation swings the framing
 *    around behind the aeroplane instead of dragging the world with it. The lag
 *    is bounded, so the camera always catches up and never lets the jet leave
 *    the frame.
 *  - The camera's own roll follows only a **fraction** of the aircraft's. Fully
 *    locked and the horizon spins; fully stabilised and it reads as an arcade
 *    camera bolted to the sky. A third of the way in between keeps the roll
 *    legible while the horizon stays a horizon.
 *  - Position, distance and field of view each get their **own** critically
 *    damped spring. Sharing one smoothing constant means whichever channel is
 *    tuned last wins, and coupling distance to position is what made hard
 *    manoeuvres feel like the camera was being thrown around.
 *
 * Every spring is `dt`-correct: the framing is identical at 30, 60 and 144 fps.
 */

/** Radians of free-look per pixel of pointer travel. */
const LOOK_SENSITIVITY = 0.0022;
/**
 * Backstop on the accumulated look pitch, radians.
 *
 * Deliberately larger than the elevation limit below: the real constraint is
 * on the resulting view angle, which `applyLook` applies (with anti-windup) so
 * a mode's own framing offset cannot eat into the player's range. This value
 * only exists so the accumulator stays finite for modes that consume it
 * directly, such as the cockpit head-turn.
 */
const LOOK_PITCH_LIMIT = 1.95;
/**
 * How close to straight up or straight down the orbit may get, radians (~85°).
 *
 * Applied to the *resulting* elevation rather than to the player's input, so
 * it is a real limit on the view angle instead of one that a mode's own
 * framing offset silently eats into. Short of 90° so the view never crosses
 * the pole and flips.
 */
const MAX_LOOK_ELEVATION = 1.48;
/** Bounds on the chase distance multiplier from the scroll wheel. */
const ZOOM_MIN = 0.72;
const ZOOM_MAX = 2.8;
/** Close default framing: just aft of the tail, not several wingspans away. */
// A little further out than framing alone would ask for. Standing off buys
// angular headroom: the same metres of airframe movement subtend a smaller angle
// at the eye, so a manoeuvre that would have thrown a tight shot around merely
// moves the jet within this one. Distance is the cheapest shake mitigation there
// is, and the only one that costs nothing but a slightly smaller aeroplane.
export const CHASE_DISTANCE_SPANS = 1.62;
export const CHASE_HEIGHT_SPANS = 0.32;

/**
 * How quickly the camera's reference frame chases the airframe's attitude.
 *
 * Low enough that a snap roll visibly swings the framing; high enough that the
 * camera is back behind the tail within a few tenths of a second.
 */
const FRAME_TRACK_RATE = 9.0;
/**
 * Hard ceiling on how far the camera frame may lag, radians (~31°).
 *
 * Without it a sustained high roll rate walks the lag up without bound and the
 * aircraft ends up sideways in frame. With it the camera has a defined worst
 * case, which is what keeps terrain-proximity flying readable.
 *
 * Deliberately generous — it is a backstop, not a working limit. A clamp that
 * engages in normal flying is a hard correction on every frame it engages, so
 * the useful setting is one the aeroplane reaches only in genuinely extreme
 * rotation, where being briefly off-axis in frame is honest information.
 */
export const MAX_FRAME_LAG = 0.55;
/** Share of the aircraft's roll the camera adopts. */
const HORIZON_ROLL_BLEND = 0.32;
/** Natural frequency of the position spring, rad/s. */
/**
 * Widest the field of view may open beyond a mode's base, degrees.
 *
 * The camera breathes; it does not zoom. Chase sits at 60°, so this puts the
 * whole range inside 56–74° however fast the aircraft is going and however
 * violent the manoeuvre — a change the viewer feels as speed rather than
 * noticing as a lens.
 */
const FOV_HEADROOM = 14;
/**
 * How quickly the field of view answers, rad/s.
 *
 * The slowest channel in the camera on purpose. FOV is the one thing a viewer
 * reads as *the shot* changing rather than the aeroplane moving, so it has to
 * arrive well behind everything else.
 */
const FOV_RESPONSE = 1.3;
/**
 * Ceiling on how fast the camera itself may rotate, rad/s (~200°/s).
 *
 * The aircraft may rotate at several hundred degrees a second. The camera
 * filming it does not need to, and a shot that tries reproduces the airframe's
 * angular velocity in the viewport — which is the difference between watching a
 * spin and being in one.
 *
 * Generous enough that ordinary framing and a deliberate free-look drag never
 * reach it, so it behaves as a backstop against extreme aircraft states rather
 * than as lag the player can feel. Applied as a slerp toward the desired
 * attitude, so hitting it degrades into smooth trailing rather than a clamp.
 *
 * Not applied in Cockpit: the pilot is strapped into the airframe, and their
 * head genuinely does rotate with it.
 */
const MAX_CAMERA_ANGULAR_RATE = 3.5;

const POSITION_SPRING = 12.0;
const POSITION_SPRING_CINEMATIC = 5.5;

const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Critically damped spring on a vector, closed form.
 *
 * Same solution the position spring uses, but operating on a caller-supplied
 * velocity so several independent quantities can each be sprung without
 * sharing state. Closed form rather than integrated, so it is exact at any
 * frame rate and can never overshoot.
 */
function springVector(
  current: THREE.Vector3,
  target: THREE.Vector3,
  velocity: THREE.Vector3,
  frequency: number,
  dt: number
): void {
  if (!(dt > 0)) return;
  const omega = Math.max(0.0001, frequency);
  const decay = Math.exp(-omega * dt);
  for (const axis of ["x", "y", "z"] as const) {
    const error = current[axis] - target[axis];
    const scaled = (velocity[axis] + omega * error) * dt;
    current[axis] = target[axis] + (error + scaled) * decay;
    velocity[axis] = (velocity[axis] - omega * scaled) * decay;
  }
}

export class CameraController {
  private modeIndex = 0;
  private orbitAngle = 0;
  /** 0..1 crossfade into the manoeuvre-law camera; see `setManeuverBlend`. */
  private maneuverBlend = 0;
  /**
   * The framing `ManeuverCameraDirector` has asked for.
   *
   * Held rather than passed per call, because the director runs once per frame
   * in the game loop and the camera is updated from several places (the idle
   * shot, the flying shot, the menu backdrop) that must all see the same
   * framing. A default-constructed state is exactly "no manoeuvre", so a camera
   * nobody has told about the aircraft behaves as it always did.
   */
  private maneuverCamera: Readonly<ManeuverCameraState> = createManeuverCameraState();
  /** Where the aircraft is actually going — the high-alpha shot needs it. */
  private readonly velocityDirection = new THREE.Vector3(0, 0, 1);
  private hasVelocityDirection = false;
  /** Elapsed seconds driving the slow Zen cinematic camera moves. */
  private zenTime = 0;

  /**
   * Free-look offset, radians, relative to whatever the mode would frame.
   *
   * Held rather than sprung back: a player checking their six or watching a
   * target through a turn wants the view to stay where they put it. It is
   * cleared on a teleport and on a mode change, where the old angles would be
   * meaningless.
   */
  private lookYaw = 0;
  private lookPitch = 0;
  /** Chase distance multiplier from the wheel. */
  private zoom = 1;
  private readonly lookRotation = new THREE.Quaternion();
  private readonly lookEuler = new THREE.Euler(0, 0, 0, "YXZ");

  private readonly desiredPosition = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();
  private readonly smoothedLook = new THREE.Vector3();
  /**
   * The aim point expressed *relative to the aircraft*, raw and smoothed.
   *
   * This pair is the whole reason the shot is steady under an irregular frame
   * time, and the reasoning is the same one that made `smoothedOffset` operate
   * on the offset rather than on the world position — it simply had not been
   * applied to the aim.
   *
   * A first-order filter tracking a *moving* target settles to a lag, and the
   * discrete lag is a function of the step: `v/k − v·dt/2` to first order. So
   * with a world-space aim point riding along at 240 m/s and a frame time that
   * wobbles by a couple of milliseconds — which every real display does — the
   * aim slid fore and aft along the flight path by centimetres *every frame*.
   * The camera sits above and behind that point, so a change in aim range tilts
   * the boresight, and the result was a 1.3 px alternating jitter with the
   * aircraft flying perfectly smoothly and the camera's relative position
   * measuring exactly zero movement.
   *
   * Filtering the aim in the aircraft's own frame removes the moving target
   * entirely: translation contributes nothing however fast the aeroplane is
   * going, and what remains to ease is only the framing swinging around as the
   * airframe rotates — which is the part that should ease. Both the camera's
   * position and its aim are then aircraft-relative quantities, so the vector
   * between them cannot depend on how far the aeroplane moved this frame.
   */
  private readonly lookOffset = new THREE.Vector3();
  private readonly smoothedLookOffset = new THREE.Vector3();
  private lookOffsetInitialised = false;
  private readonly offset = new THREE.Vector3();
  private readonly targetQuaternion = new THREE.Quaternion();
  private readonly tmp = new THREE.Vector3();
  /** Scratch for the pole guard that keeps `lookAt` defined overhead. */
  /** Last frame's camera attitude, for the angular-rate ceiling. */
  private readonly previousQuaternion = new THREE.Quaternion();
  private hasPreviousQuaternion = false;
  /** Scratch for the rate limiter; the camera path allocates nothing. */
  private readonly desiredQuaternion = new THREE.Quaternion();
  /**
   * 0..1 how much of the automatic framing is in charge.
   *
   * Falls to zero while the player is looking around and returns slowly
   * afterwards, so the director cannot pull the shot one way while the hand
   * pulls it the other. See `updateChase`.
   */
  private directorAuthority = 1;
  private readonly viewDirection = new THREE.Vector3();
  private readonly poleUp = new THREE.Vector3();

  /**
   * The camera's own attitude reference — a lagged copy of the airframe's.
   *
   * This, not the aircraft's live orientation, is what the chase offset is
   * built from. It is the single piece of state that separates "the camera
   * shows the aircraft manoeuvring" from "the camera manoeuvres".
   */
  private readonly frameQuaternion = new THREE.Quaternion();
  private frameInitialised = false;
  private frameLag = 0;
  private readonly frameForward = new THREE.Vector3();
  private readonly frameRight = new THREE.Vector3();
  private readonly frameUp = new THREE.Vector3();
  /**
   * A very slowly tracking copy of the frame's forward direction.
   *
   * This is what "world stabilisation" is built out of. During a spin the
   * airframe's heading sweeps through a full circle every second or so; a camera
   * offset built from it orbits with the aeroplane, and the result on screen is
   * a stationary aircraft in a spinning world — the exact opposite of what is
   * happening. Blending the offset toward this near-fixed direction instead lets
   * the aircraft rotate *inside* the frame against a readable horizon, which is
   * the only way a spin is legible from outside at all.
   */
  private readonly stableForward = new THREE.Vector3(0, 0, 1);
  /** The offset direction actually used, after world stabilisation. */
  private readonly framingForward = new THREE.Vector3();
  private readonly cameraUp = new THREE.Vector3(0, 1, 0);

  /** Velocity of the position spring, so it is a spring and not a lerp. */
  private readonly positionVelocity = new THREE.Vector3();
  /**
   * The chase offset actually in use, and its spring velocity.
   *
   * Smoothing the offset rather than the world position is what makes the
   * shot immune to the aircraft's own motion; see `updateChase`.
   */
  private readonly smoothedOffset = new THREE.Vector3();
  private readonly offsetVelocity = new THREE.Vector3();
  private offsetInitialised = false;
  private readonly distanceSpring = new CriticalDamper(1);
  private readonly fovSpring = new CriticalDamper(60);
  /** Longitudinal camera compression under acceleration and g. */
  private readonly inertiaSpring = new CriticalDamper(0);

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  get mode(): CameraMode {
    return MODES[this.modeIndex];
  }

  /** Degrees the camera frame is currently behind the airframe. */
  get lagDegrees(): number {
    return (this.frameLag * 180) / Math.PI;
  }

  /**
   * The accumulated free-look offset, radians.
   *
   * Read-only, and read by the development telemetry panel only. Exposed so a
   * human can watch these run while the aircraft's own pose sits still — the
   * one thing that makes "the camera is not flying the aeroplane" checkable
   * from inside the running game rather than only from a test.
   */
  get lookAngles(): { yaw: number; pitch: number } {
    return { yaw: this.lookYaw, pitch: this.lookPitch };
  }

  /** Deterministic development/visual-QA pose; ordinary input still uses look(). */
  setLookAngles(yawRadians: number, pitchRadians: number): void {
    this.lookYaw = THREE.MathUtils.clamp(yawRadians, -Math.PI, Math.PI);
    this.lookPitch = THREE.MathUtils.clamp(
      pitchRadians,
      -LOOK_PITCH_LIMIT,
      LOOK_PITCH_LIMIT
    );
  }

  cycle(): CameraMode {
    this.modeIndex = (this.modeIndex + 1) % MODES.length;
    this.recentre();
    // Orbit sweeps continuously from the moment the controller is built, so
    // without this it was entered at whatever azimuth the clock happened to be
    // at — the aircraft appeared from a different angle every time, which is
    // most of why cycling through the modes looked like each one framed the
    // aeroplane differently. Every mode now starts from directly astern.
    this.orbitAngle = 0;
    return this.mode;
  }

  /**
   * Pan the view by a pointer delta, in pixels.
   *
   * Fed from the pointer-lock stream, so this is raw hand movement with no
   * screen edge to run into and no button to hold.
   */
  look(deltaX: number, deltaY: number): void {
    if (deltaX === 0 && deltaY === 0) return;
    this.lookYaw -= deltaX * LOOK_SENSITIVITY;
    this.lookPitch = THREE.MathUtils.clamp(
      this.lookPitch - deltaY * LOOK_SENSITIVITY,
      -LOOK_PITCH_LIMIT,
      LOOK_PITCH_LIMIT
    );
  }

  /** Pull the chase camera in or push it out, from a wheel delta. */
  zoomBy(delta: number): void {
    if (delta === 0) return;
    this.zoom = THREE.MathUtils.clamp(this.zoom * Math.exp(delta * 0.0012), ZOOM_MIN, ZOOM_MAX);
  }

  /** Drop the free-look offset back to the mode's own framing. */
  recentre(): void {
    this.lookYaw = 0;
    this.lookPitch = 0;
  }

  /**
   * Retained as a no-op. The camera does not shake — at all, ever.
   *
   * ## Why there is no shake channel any more
   *
   * There used to be one: an impulse accumulator, a multi-sine oscillator and a
   * displacement added straight to `camera.position` every frame, fed by
   * airframe separation, load factor, turbulence, sonic booms and crashes. It
   * was carefully built — time-coherent rather than per-frame random, held under
   * 5 Hz so it did not alias at 30 fps — and it was the wrong feature.
   *
   * Vibrating the viewport does not make a manoeuvre feel violent; it makes it
   * *unreadable*, and it hides the one thing worth watching. A 200°/s roll
   * filmed by a stabilised rig looks far more dramatic than the same roll seen
   * through a camera that is shaking about it, because the aircraft's own motion
   * is the drama and the camera's job is to let you see it.
   *
   * The division of labour now:
   *
   * ```
   *   PHYSICS VIOLENCE       the aircraft
   *   AERODYNAMIC VIOLENCE   sound, and later haptics
   *   VISUAL DRAMA           framing, FOV, horizon, the airframe's own motion
   *   CAMERA VIBRATION       zero
   * ```
   *
   * Kept as a no-op rather than deleted because the crash and shock-wave paths
   * call it, and a silent no-op is clearer than threading a removal through
   * unrelated event code. It is deliberately impossible to re-enable by passing
   * a bigger number.
   */
  addShake(amount: number): void {
    void amount;
  }

  /**
   * How much of the manoeuvre-law camera is switched in, 0..1.
   *
   * ## Why Direct Law needs its own camera at all
   *
   * The chase camera was tuned against Normal Law, where the flight control
   * system caps roll rate and alpha and the airframe simply cannot rotate faster
   * than the shot can absorb. Direct Law removes those caps, and the rates it
   * reaches are not a little higher — they are several times higher. Every
   * adaptive term in `updateChase` saturates well before the aircraft does, and
   * past saturation the camera stops adapting while the airframe keeps
   * accelerating. That is where the instability came from: not noise, but a
   * shot still trying to convoy with an aeroplane that has left its tracking
   * envelope.
   *
   * The compensation below is *presentational only*. Nothing here touches the
   * flight model, and the aircraft flies exactly the same manoeuvre whether the
   * camera is watching it or not.
   */
  setManeuverBlend(blend: number): void {
    this.maneuverBlend = Number.isFinite(blend)
      ? Math.max(0, Math.min(1, blend))
      : 0;
  }

  /**
   * Adopt the framing the manoeuvre camera director has derived.
   *
   * The director watches the aircraft's *trajectory*; this class remains the
   * execution layer that springs toward what it asked for. Keeping the two
   * apart is what stops the camera from ever inferring a manoeuvre from a key:
   * nothing that reaches this method has seen an input.
   */
  setManeuverCamera(state: Readonly<ManeuverCameraState>): void {
    this.maneuverCamera = state;
  }

  /** The direction the aircraft is actually travelling, for high-alpha framing. */
  setVelocityDirection(direction: THREE.Vector3): void {
    if (!Number.isFinite(direction.lengthSq()) || direction.lengthSq() < 1e-6) return;
    this.velocityDirection.copy(direction).normalize();
    this.hasVelocityDirection = true;
  }

  /** No-op: there are no impulses to clear. See `addShake`. */
  clearShake(): void {}

  /**
   * Place the camera at its ideal spot immediately, with no easing. Called when
   * the aircraft teleports — otherwise the camera spends the first seconds
   * flying in from wherever it happened to be, with the aircraft sliding across
   * frame or off it entirely.
   */
  snapTo(aircraft: Aircraft): void {
    const size = aircraft.visualSpan;
    this.recentre();
    this.camera.position
      .copy(aircraft.position)
      .addScaledVector(aircraft.forwardVector, -CHASE_DISTANCE_SPANS * size * this.zoom);
    this.camera.position.y += CHASE_HEIGHT_SPANS * size;
    this.smoothedLook.copy(aircraft.position);
    this.smoothedLookOffset.set(0, 0, 0);
    this.lookOffsetInitialised = false;
    this.positionVelocity.set(0, 0, 0);
    // Let the next frame seat the chase offset from scratch rather than
    // easing across from wherever the previous flight left it.
    this.offsetInitialised = false;
    this.offsetVelocity.set(0, 0, 0);
    this.distanceSpring.reset(1);
    this.inertiaSpring.reset(0);
    this.frameInitialised = false;
    this.frameLag = 0;
    this.hasPreviousQuaternion = false;
    this.directorAuthority = 1;
    this.zenTime = 0;
    this.hasVelocityDirection = false;
    this.stableForward.set(0, 0, 0);
    this.cameraUp.set(0, 1, 0);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.smoothedLook);
  }

  /**
   * Move the controller's hidden smoothing state into a new floating-origin
   * frame. Rebasing only the visible camera leaves `smoothedLook` and
   * `desiredPosition` kilometres away in the old frame; the next update then
   * eases toward those stale points and produces the periodic position jump the
   * player sees during long flights.
   *
   * The spring's *velocity* and the camera's attitude reference are vectors in
   * that frame too, and a tangent-frame change rotates them. Translating the
   * positions but leaving these behind puts a small false rotation into the
   * framing on every rebase, which over a long flight accumulates.
   */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    rebaseRenderPosition(this.desiredPosition, oldOrigin, newOrigin, this.desiredPosition);
    rebaseRenderPosition(this.lookTarget, oldOrigin, newOrigin, this.lookTarget);
    rebaseRenderPosition(this.smoothedLook, oldOrigin, newOrigin, this.smoothedLook);

    const rotation = renderFrameRotation(oldOrigin, newOrigin);
    this.positionVelocity.applyQuaternion(rotation);
    // The chase offset is a direction in the render frame, so a rebase turns
    // it with the frame. Left alone it would point somewhere else entirely
    // and the camera would swing round the aircraft on the next frame.
    this.smoothedOffset.applyQuaternion(rotation);
    this.offsetVelocity.applyQuaternion(rotation);
    // The aim is an offset in the render frame for exactly the same reason, and
    // it is the one the eye notices: left unrotated the camera would look off
    // into empty sky for a frame after every rebase.
    this.smoothedLookOffset.applyQuaternion(rotation);
    if (this.frameInitialised) this.frameQuaternion.premultiply(rotation).normalize();
    // The rate ceiling compares against last frame's attitude, which was
    // expressed in the old tangent frame; carrying it over unrotated would read
    // as a huge one-frame rotation and throttle the camera for a moment.
    if (this.hasPreviousQuaternion) this.previousQuaternion.premultiply(rotation).normalize();
    this.cameraUp.applyQuaternion(rotation).normalize();
    // Directions in the render frame turn with it. Left behind, the world
    // stabilisation reference would point somewhere else entirely and the shot
    // would swing round the aircraft on the frame after every rebase.
    if (this.stableForward.lengthSq() > 1e-6) {
      this.stableForward.applyQuaternion(rotation).normalize();
    }
    if (this.hasVelocityDirection) this.velocityDirection.applyQuaternion(rotation).normalize();
  }

  update(
    aircraft: Aircraft,
    dt: number,
    groundElevation = 0,
    stableRide = false,
    zenCinematic = false
  ): void {
    // A non-finite aircraft position would propagate NaN irreversibly through
    // every spring and leave the camera permanently dead. The flight model
    // sanitises its own state, but the camera must never trust it blindly.
    if (!Number.isFinite(aircraft.position.lengthSq())) return;


    const state = aircraft.state as Aircraft["state"] | undefined;
    const speed = state?.airspeed ?? 0;
    const loadFactor = state?.gForce ?? 1;
    const reheat = state?.afterburnerLevel ?? 0;

    // ── Speed and g feedback ────────────────────────────────────────────────
    // Both are deliberately small. A camera that pumps its field of view every
    // time the throttle moves reads as arcade; a few degrees of stretch that
    // arrives with reheat and leaves with it reads as speed.
    // Speed only — *not* reheat. Throttle is a control input, and a camera that
    // answers a control input is a camera the player can shake on purpose: S, B
    // and Space all changed the spool state, which pumped the field of view and
    // the standoff together. Speed is a state the aeroplane arrives at, and it
    // changes slowly enough to read as speed rather than as the shot moving.
    const speedStretch = THREE.MathUtils.smoothstep(speed, 180, 620) * 6;
    const baseFov = this.mode === "Cockpit" ? 74 : this.mode === "Cinematic" ? 70 : 60;
    // The cockpit is welded to the airframe and is deliberately excluded from
    // every cinematic term: pointing the pilot's own view away from the nose
    // because a manoeuvre was detected is not a camera decision, it is a lie.
    // ── One desired field of view, one response ─────────────────────────────
    // Every contribution — speed, and the manoeuvre director's own offset — is
    // summed into a single target and then clamped into a stated band before it
    // reaches a single critically damped spring. Nothing else in the class may
    // touch `camera.fov`.
    //
    // Several systems each nudging the FOV on their own timescale is how a
    // camera ends up pumping: two slow terms moving in opposite directions read
    // as breathing that never settles. One target cannot do that.
    const targetFov = this.mode === "Cockpit"
      ? baseFov
      : THREE.MathUtils.clamp(
        baseFov + speedStretch + this.maneuverCamera.fovOffset,
        baseFov - 4,
        baseFov + FOV_HEADROOM
      );
    // Slow on purpose. Field of view is the one channel a viewer reads as the
    // *shot* changing rather than the aircraft moving, so it has to arrive
    // well behind the throttle — a FOV that tracks reheat closely pumps the
    // frame on every burner transient.
    this.camera.fov = this.fovSpring.step(targetFov, FOV_RESPONSE, dt);
    this.camera.updateProjectionMatrix();

    // Under load the camera settles back into the shot, the way a chase aircraft
    // does when the aeroplane it is filming pulls away from it.
    // Load only, at about a third of what it was, and sprung far more slowly.
    // The reheat term meant every throttle press moved the camera; the old rate
    // meant a speed-brake deceleration or a rudder-induced load change arrived
    // in a quarter of a second, which is exactly fast enough to read as a jolt.
    const inertiaTarget = stableRide
      ? 0
      : THREE.MathUtils.clamp((Math.abs(loadFactor) - 1) * 0.02, -0.08, 0.2);
    this.inertiaSpring.step(inertiaTarget, 1.1, dt);
    void reheat;

    if (zenCinematic) {
      // Zen is a presentation: the camera is never welded static behind the
      // tail — it drifts around the aircraft on a slow, stabilised arc, breathing
      // in and out, so the ride reads as a piece of film rather than a chase cam.
      this.updateZenCinematic(aircraft, dt, Math.max(0, aircraft.position.y - groundElevation));
    } else if (this.mode === "Cockpit") {
      this.updateCockpit(aircraft, dt);
    } else if (this.mode === "Orbit") {
      this.updateOrbit(aircraft, dt);
    } else {
      this.updateChase(
        aircraft,
        dt,
        this.mode === "Cinematic",
        stableRide,
        Math.max(0, aircraft.position.y - groundElevation)
      );
    }

    // No buffet block here, and none anywhere else: see `addShake`. The camera
    // is a stabilised rig, so the only things that move it are composition
    // decisions, each of them critically damped and measured in seconds.

    this.keepAboveGround(groundElevation);
    this.limitAngularRate(dt);
  }

  /**
   * Hold the camera's own rotation below a cinematic ceiling.
   *
   * The last thing that happens each frame, so it bounds whatever every mode
   * above decided rather than being something they each have to respect. A
   * fighter can rotate at several hundred degrees a second; reproducing that in
   * the viewport is the difference between watching a spin and being in one.
   *
   * A slerp rather than a clamp: at the limit the camera trails the attitude it
   * wanted and keeps closing on it, so the ceiling degrades into smooth lag
   * instead of a per-frame correction. Cockpit is exempt — the pilot is bolted
   * to the airframe and their head really does go round with it.
   */
  private limitAngularRate(dt: number): void {
    if (!(dt > 0) || this.mode === "Cockpit") {
      this.previousQuaternion.copy(this.camera.quaternion);
      this.hasPreviousQuaternion = true;
      return;
    }
    if (!this.hasPreviousQuaternion) {
      this.previousQuaternion.copy(this.camera.quaternion);
      this.hasPreviousQuaternion = true;
      return;
    }

    this.desiredQuaternion.copy(this.camera.quaternion);
    const travelled = this.previousQuaternion.angleTo(this.desiredQuaternion);
    const allowed = MAX_CAMERA_ANGULAR_RATE * dt;
    if (travelled > allowed && travelled > 1e-6) {
      this.camera.quaternion
        .copy(this.previousQuaternion)
        .slerp(this.desiredQuaternion, allowed / travelled);
    }
    this.previousQuaternion.copy(this.camera.quaternion);
  }

  /**
   * Push the camera up out of the terrain.
   *
   * A chase camera sits behind and below the aircraft's flight path, so on
   * takeoff, in a climb, or over rising ground it ends up *inside* the hill
   * behind you — and because terrain is single-sided you see straight through
   * the world from underneath. Clamping here is the cheapest reliable fix, and
   * it runs after shake so a jolt can't punch through either.
   */
  private keepAboveGround(groundElevation: number): void {
    // The cockpit view is welded to the airframe: if the aircraft is that low,
    // moving the camera would just decouple the view from the aeroplane.
    if (this.mode === "Cockpit") return;

    // groundElevation is a render-local Y — which, with a floating origin
    // anchored above sea level, is legitimately negative. Do NOT clamp it to 0,
    // or the camera gets pinned a kilometre above the aircraft.
    const floor = groundElevation + GROUND_CLEARANCE;
    if (this.camera.position.y < floor) this.camera.position.y = floor;
  }

  /**
   * Advance the camera's lagged attitude reference.
   *
   * Two things happen here. The reference slerps toward the airframe at a fixed
   * rate — that is the lag, and it is what makes a fast roll readable. Then the
   * remaining error is measured and, if it exceeds `MAX_FRAME_LAG`, the
   * reference is pulled forward until it does not. The clamp is what stops a
   * sustained 200°/s roll from walking the camera round to the aircraft's side.
   */
  private trackFrame(
    aircraft: Aircraft,
    dt: number,
    rate: number,
    maxLag = MAX_FRAME_LAG
  ): void {
    if (!this.frameInitialised) {
      this.frameQuaternion.copy(aircraft.orientation);
      this.frameInitialised = true;
      this.frameLag = 0;
    } else {
      this.frameQuaternion.slerp(aircraft.orientation, approachFactor(rate, dt));
      const lag = this.frameQuaternion.angleTo(aircraft.orientation);
      if (lag > maxLag) {
        this.frameQuaternion.slerp(aircraft.orientation, 1 - maxLag / lag);
      }
      this.frameLag = Math.min(lag, maxLag);
    }

    this.frameForward.set(0, 0, 1).applyQuaternion(this.frameQuaternion);
    this.frameRight.set(1, 0, 0).applyQuaternion(this.frameQuaternion);
    this.frameUp.set(0, 1, 0).applyQuaternion(this.frameQuaternion);

    // The world-stabilised reference follows the airframe only over seconds, so
    // rotation faster than that simply does not reach it.
    if (!this.frameInitialised || this.stableForward.lengthSq() < 1e-6) {
      this.stableForward.copy(this.frameForward);
    } else {
      this.stableForward.lerp(this.frameForward, approachFactor(0.7, dt)).normalize();
    }
  }

  /**
   * Ease this frame's `lookTarget` into `smoothedLook`, in the aircraft's frame.
   *
   * The single place any mode is allowed to arrive at an aim point, so there is
   * exactly one filter between "where the shot wants to look" and "where the
   * camera looks" — see `lookOffset` for why that filter must not operate in
   * world space. `rate` of zero, or a first call, seats the aim immediately.
   */
  private composeLook(
    aircraftPosition: THREE.Vector3,
    rate: number,
    dt: number
  ): void {
    this.lookOffset.subVectors(this.lookTarget, aircraftPosition);
    if (!this.lookOffsetInitialised || !(rate > 0) || !(dt > 0)) {
      this.smoothedLookOffset.copy(this.lookOffset);
      this.lookOffsetInitialised = true;
    } else {
      this.smoothedLookOffset.lerp(this.lookOffset, approachFactor(rate, dt));
    }
    this.smoothedLook.copy(aircraftPosition).add(this.smoothedLookOffset);
  }

  private updateChase(
    aircraft: Aircraft,
    dt: number,
    cinematic: boolean,
    stableRide: boolean,
    altitudeAGL: number
  ): void {
    const size = aircraft.visualSpan;

    // ── Speed-adaptive tracking ─────────────────────────────────────────────
    // During aggressive maneuvers (high G-load or fast angular velocity) the
    // camera tightens up to convoy with the jet, the way a chase aircraft
    // would. During straight-and-level it relaxes to a cinematic softness.
    const state = aircraft.state as Aircraft["state"] | undefined;
    const gLoad = Math.abs(state?.gForce ?? 1);
    const angularSpeed = state?.angularVelocity?.length() ?? 0;
    // 0..1 aggressiveness, peaks during snap rolls and high-G turns. Unchanged:
    // this is the Normal-Law signal and it is correctly scaled for the rates a
    // protected law can reach.
    const aggressiveness = THREE.MathUtils.clamp(
      (gLoad - 1.5) * 0.25 + angularSpeed * 0.3,
      0,
      1
    );

    // ── Manoeuvre stabilisation ──────────────────────────────────────────────
    // A *second*, independent signal, and it has to be second rather than a
    // rescaling of the first.
    //
    // The tempting fix for "the camera saturates at Direct-Law rates" is to
    // widen `aggressiveness`'s scale so it stops pinning at 1. That is worse
    // than useless: widening the scale also *lowers* the term at every moderate
    // rate, so the camera eases off less during exactly the manoeuvres it
    // already handled, and the compensation runs backwards.
    //
    // So aggressiveness keeps its range and this adds on top of it — driven by
    // raw angular speed over a band that reaches out to genuinely post-stall
    // rotation, and gated on the manoeuvre blend so Normal Law is untouched. It
    // is monotone by construction: more rotation, or more Direct Law, always
    // means a steadier shot and never a busier one.
    const maneuverStabilise =
      this.maneuverBlend * THREE.MathUtils.smoothstep(angularSpeed, 1.5, 9);

    // ── Two separate channels, deliberately pulled apart ────────────────────
    // These used to share one multiplier, which is why hard manoeuvring looked
    // violent: tightening the *attitude* tracking during a snap roll makes the
    // camera follow the roll more rigidly, so the whole world spins with the
    // aircraft. Position and attitude want opposite responses.
    //
    //  - POSITION tightens, so the jet cannot outrun the shot and shrink into
    //    the distance. This is what keeps it framed.
    //  - ATTITUDE loosens, so a fast rotation is absorbed as camera lag
    //    instead of being transmitted to the viewer. The frame lag clamp in
    //    `trackFrame` still guarantees it catches up within a bounded angle,
    //    so this is a softer chase, never a lost one.
    //
    // Both channels are pushed further in the manoeuvre law. Attitude tracking
    // in particular: the shot has to go *soft* precisely when the airframe is
    // rotating hardest, or a 400°/s rolling pull is transmitted whole to the
    // viewer and the world spins instead of the aeroplane.
    // ── The shot does not chase harder when the flying gets harder ──────────
    // This used to tighten the position spring by up to 75 % with load and
    // angular rate, on the reasoning that the jet must not outrun the frame. It
    // is the wrong instinct and it is most of what read as "the camera shakes":
    // a stiffer spring transmits more of the airframe's motion, so precisely
    // when the aeroplane is rotating hardest the camera was tracking it most
    // rigidly and passing every twitch straight to the viewer.
    //
    // The offset is smoothed between two bounded offsets, so the aircraft cannot
    // leave the frame by construction and nothing has to yank it back. A hard
    // manoeuvre is now allowed to swing the jet across the frame — and briefly
    // out of it, at Direct-law rates — which is what a real chase aircraft looks
    // like and is far more readable than a shot that judders trying to prevent it.
    const positionBoost = 1;
    // Constant. Easing the attitude tracking *with* the manoeuvre sounds right —
    // go softer when the aircraft rotates harder — but it makes the tracking
    // rate itself a function of the airframe's motion, so rudder or a hard pull
    // changed how the camera followed while it was following. A fixed, soft rate
    // is both calmer and predictable.
    const attitudeEase = 1 - maneuverStabilise * 0.35;
    void aggressiveness;
    const maneuver = this.maneuverCamera;
    const baseTrackRate = cinematic ? FRAME_TRACK_RATE * 0.7 : FRAME_TRACK_RATE;
    this.trackFrame(
      aircraft,
      dt,
      baseTrackRate * attitudeEase * maneuver.trackRateScale,
      // A *constant* lag allowance, generous enough that the clamp effectively
      // never fires. It used to widen with the manoeuvre — which did keep the
      // clamp quiet, but made the allowance itself a moving target: the frame
      // was permitted to trail further exactly while the aircraft was rotating
      // hardest, and then had that permission withdrawn as the rate fell, so it
      // swung back. A fixed ceiling the aeroplane rarely reaches is both calmer
      // and simpler to reason about.
      MAX_FRAME_LAG * maneuver.lagScale
    );

    // The direction the chase offset is built from. At `worldStabilisation` = 0
    // this is the airframe reference and the camera rides the aeroplane; at 1 it
    // is the near-fixed world direction and the aeroplane rotates in frame.
    this.framingForward
      .copy(this.frameForward)
      .lerp(this.stableForward, maneuver.worldStabilisation * this.directorAuthority);
    if (this.framingForward.lengthSq() < 1e-6) this.framingForward.copy(this.frameForward);
    this.framingForward.normalize();

    // Distance gets its own spring so it can breathe with the shot — a little
    // further out under load, so a hard pull reveals more of where the aircraft
    // is going rather than filling the frame with aeroplane.
    const baseDistance = (cinematic ? 2.45 : CHASE_DISTANCE_SPANS)
      * size
      * this.zoom
      * maneuver.distanceScale;
    const distance = this.distanceSpring.step(1 + this.inertiaSpring.position * 0.28, 1.2, dt)
      * baseDistance;
    const height = (cinematic ? 0.58 : CHASE_HEIGHT_SPANS) * size;
    // Cinematic sits slightly off the centreline for a three-quarter view, but
    // only slightly. At the old 0.95 spans the aircraft sat hard against the
    // left of frame while Chase centred it, so pressing C read as the aircraft
    // tilting rather than the shot changing. The modes should differ in
    // distance, height and motion — not in where the jet is on screen.
    const side = cinematic ? 0.34 * size : 0;
    const freeLookActive = Math.abs(this.lookYaw) > 1e-5 || Math.abs(this.lookPitch) > 1e-5;

    // ── The player's view wins ──────────────────────────────────────────────
    // While the player is looking around, the automatic framing stands down.
    // Not because it is wrong, but because two things moving the same shot in
    // different directions is micro-oscillation the player cannot diagnose:
    // they drag left, the director's lateral offset or world stabilisation
    // eases right, and the view hunts.
    //
    // The lead terms were already suppressed. This extends it to every framing
    // channel that can fight a deliberate look — where the camera stands, and
    // how much of the horizon it keeps.
    //
    // Faded rather than switched, and reacquired far more slowly than it is
    // given up: letting go of the look must not snap the shot home.
    const authorityTarget = freeLookActive ? 0 : 1;
    this.directorAuthority += (authorityTarget - this.directorAuthority)
      * approachFactor(freeLookActive ? 4 : 0.5, dt);
    const authority = this.directorAuthority;

    // Build the chase offset from the *lagged* frame, then swing it around the
    // aircraft by the free-look angles. Rotating the offset rather than the
    // camera keeps the aeroplane in frame while the view orbits it.
    this.offset
      .copy(this.framingForward)
      .multiplyScalar(-distance)
      .addScaledVector(this.frameRight, side + maneuver.lateralOffset * size * authority);
    // Lift along world up, not the airframe's, so the camera doesn't rise and
    // fall through the aircraft as it rolls.
    this.offset.y += height + maneuver.verticalOffset * size * authority;
    this.applyLook(this.offset);

    // ── The camera rides the aircraft; only the framing eases ───────────────
    // This is the whole reason the shot is steady, and it is worth being
    // explicit about because the obvious implementation is the wrong one.
    //
    // Springing the camera's *world position* toward a target that is itself
    // moving at 300 m/s can never be smooth: a damped follower always trails a
    // moving target, the trail grows with speed, and every change in speed —
    // every second of a takeoff roll — changes the trail length. That shows up
    // on screen as the aircraft sliding forwards and backwards in the frame,
    // which is exactly the jerk that survived the velocity feed-forward: feed-
    // forward cancels the lag at *constant* velocity and does nothing about
    // acceleration.
    //
    // So the camera is rigidly attached to the aircraft's position, and what
    // gets smoothed is the *offset* — the direction and distance the shot sits
    // at. Translation then contributes exactly zero error however hard the
    // aircraft accelerates, because the camera is not chasing the aircraft at
    // all; it is carried by it. What remains to smooth is only the framing
    // swinging around as the airframe rotates, which is what should ease.
    //
    // It also makes the containment clamp unnecessary: an offset that is
    // smoothed between two bounded offsets is bounded by construction, so the
    // aircraft can never leave the frame and nothing has to yank it back.
    const baseOmega = stableRide
      ? (cinematic ? POSITION_SPRING_CINEMATIC * 0.8 : POSITION_SPRING * 0.75)
      : (cinematic ? POSITION_SPRING_CINEMATIC : POSITION_SPRING);
    const omega = baseOmega * positionBoost;

    if (!this.offsetInitialised) {
      this.smoothedOffset.copy(this.offset);
      this.offsetVelocity.set(0, 0, 0);
      this.offsetInitialised = true;
    } else {
      springVector(this.smoothedOffset, this.offset, this.offsetVelocity, omega, dt);
    }
    this.camera.position.copy(aircraft.position).add(this.smoothedOffset);

    // ── The aim, composed before the up vector ──────────────────────────────
    // Order matters, and it did not used to be this one. The aim was built at
    // the very end, after the pole guard had already tested the *previous*
    // frame's aim against *this* frame's camera position — two quantities from
    // different instants, differing by however far the aeroplane had moved. The
    // three raw channels (where the camera stands, where it looks, which way is
    // up) are now resolved into a single stabilised composition target, in that
    // order, and only then turned into an orientation.
    //
    // Look slightly ahead of the aircraft so it sits low in frame with the
    // world it's flying into visible above it — but aim at the aeroplane itself
    // once the view has been swung away, otherwise orbiting round the nose
    // points the camera off into empty sky.
    const lead = freeLookActive ? 0 : (0.92 + maneuver.turnLead) * size;
    this.lookTarget
      .copy(aircraft.position)
      .addScaledVector(this.frameForward, lead);
    // ── The high-alpha shot ─────────────────────────────────────────────────
    // Lead the *velocity* vector as well as the nose. In ordinary flight the two
    // point the same way and this changes nothing; at 60° alpha they are most of
    // a right angle apart, and aiming between them is what puts the nose and the
    // flight path in the same frame — which is the entire visual content of a
    // Cobra or a post-stall reversal.
    if (!freeLookActive && this.hasVelocityDirection && maneuver.velocityLead > 0.001) {
      this.lookTarget.addScaledVector(this.velocityDirection, maneuver.velocityLead * size);
    }
    // At altitude, reveal a little more of the ground and curved horizon below
    // the jet. The old fixed upward bias could leave a climb framed against
    // featureless sky, making a real increase in altitude look visually capped.
    if (!freeLookActive) {
      const altitudeReveal = THREE.MathUtils.smoothstep(altitudeAGL, 2_500, 45_000);
      this.lookTarget.y += THREE.MathUtils.lerp(0.12, -0.24, altitudeReveal) * size;
    }
    // Touchpad/mouse look is a camera orbit, never an aircraft translation. Aim
    // directly at the aircraft during the gesture and afterwards so the jet
    // stays locked to the same screen position instead of drifting while a
    // delayed look spring catches up.
    //
    // No lag clamp on the aim point. It existed to stop the look target trailing
    // too far during a fast rotation, but a clamp that engages every frame *is* a
    // hard correction every frame — judder layered on top of the rotation it was
    // meant to contain. The filter is bounded on its own and it settles instead
    // of being snatched.
    const lookRate = freeLookActive
      ? 0
      : (stableRide ? (cinematic ? 4.5 : 10) : (cinematic ? 6 : 14)) * positionBoost;
    this.composeLook(aircraft.position, lookRate, dt);

    // ── Horizon ─────────────────────────────────────────────────────────────
    // A fraction of the aircraft's roll, damped on its own timebase. Zero and
    // the roll is invisible; one and the world spins. This is the number that
    // decides whether an aggressive reversal reads as a manoeuvre or as chaos.
    // Eased back as the roll rate climbs. Holding a fixed share of a 200°/s
    // roll is what turns a reversal into a spinning horizon; giving some of
    // the horizon back to world-up keeps the manoeuvre legible without
    // flattening the roll out of the shot entirely at normal rates.
    // Give more of the horizon back to world-up as the manoeuvre gets wilder.
    // Holding a fixed share of the airframe's roll through a Direct-law rolling
    // pull is the single largest contributor to "the render is shaking": the
    // world genuinely is spinning, because the camera was told to spin with it.
    const rollBlend = freeLookActive
      ? 0
      : HORIZON_ROLL_BLEND
        * (1 - aggressiveness * 0.4)
        * (1 - maneuverStabilise * 0.8)
        // The director's own reading of how much of the roll is worth carrying,
        // derived from the measured rate and from any departure under way.
        * maneuver.rollFollow
        * (1 - maneuver.worldStabilisation * this.directorAuthority * 0.85);
    this.tmp.copy(WORLD_UP).lerp(this.frameUp, rollBlend);
    if (this.tmp.lengthSq() < 1e-6) this.tmp.copy(WORLD_UP);
    this.cameraUp.lerp(this.tmp.normalize(), approachFactor(6, dt)).normalize();

    // ── Pole guard ──────────────────────────────────────────────────────────
    // Free-look can now carry the view directly over the aircraft and directly
    // underneath it. At those two points the line of sight is parallel to
    // world up, `lookAt` has no way to decide which way is up, and the image
    // spins or collapses. Rolling the up vector into the plane of the view as
    // the pole is approached keeps the frame defined the whole way round —
    // this is the difference between an orbit that stops short and one that
    // genuinely covers the sphere.
    this.viewDirection.subVectors(this.smoothedLook, this.camera.position);
    if (this.viewDirection.lengthSq() > 1e-8) {
      this.viewDirection.normalize();
      const alignment = Math.abs(this.viewDirection.dot(this.cameraUp));
      if (alignment > 0.975) {
        // Keep the up vector valid near the pole without snapping it to the
        // airframe forward: in a hard manoeuvre `frameForward` spins fast, and
        // lerping toward that fast-moving target is exactly the jerk that read
        // as the camera "resetting" when the view passed overhead or underneath.
        // Slide the *current* up out of the line of sight instead — a
        // continuous correction that only removes the along-view component —
        // and fall back to the airframe reference only when the current up has
        // itself collapsed onto the view line.
        this.poleUp.copy(this.cameraUp).projectOnPlane(this.viewDirection);
        if (this.poleUp.lengthSq() < 1e-4) {
          this.poleUp.copy(this.frameForward).projectOnPlane(this.viewDirection);
        }
        if (this.poleUp.lengthSq() < 1e-6) {
          this.poleUp.copy(this.frameRight).projectOnPlane(this.viewDirection);
        }
        if (this.poleUp.lengthSq() > 1e-6) {
          // Blend in only as far as the alignment demands, so there is no
          // visible snap at the moment the guard engages.
          const blend = THREE.MathUtils.smoothstep(alignment, 0.975, 0.999);
          this.cameraUp.lerp(this.poleUp.normalize(), blend).normalize();
        }
      }
    }
    this.camera.up.copy(this.cameraUp);
    this.camera.lookAt(this.smoothedLook);
  }

  /**
   * Critically damped spring toward a target position.
   *
   * The closed form is unconditionally stable, so a frame that took 200 ms
   * arrives exactly where a run of 3 ms frames would have, with no ringing.
   */
  private springTo(
    current: THREE.Vector3,
    target: THREE.Vector3,
    frequency: number,
    dt: number
  ): void {
    if (!(dt > 0)) return;
    const omega = Math.max(0.0001, frequency);
    const decay = Math.exp(-omega * dt);
    for (const axis of ["x", "y", "z"] as const) {
      const error = current[axis] - target[axis];
      const scaled = (this.positionVelocity[axis] + omega * error) * dt;
      current[axis] = target[axis] + (error + scaled) * decay;
      this.positionVelocity[axis] = (this.positionVelocity[axis] - omega * scaled) * decay;
    }
  }

  private updateCockpit(aircraft: Aircraft, dt: number): void {
    const size = aircraft.visualSpan;
    // Sit in the pilot's seat: slightly up and forward of the aircraft origin.
    this.offset.set(0, 0.065 * size, 0.14 * size).applyQuaternion(aircraft.orientation);
    this.camera.position.copy(aircraft.position).add(this.offset);

    // Rigidly attached: the horizon rolls with the aircraft, as it should.
    // Free-look is applied *after* the airframe's attitude, so it reads as the
    // pilot turning their head inside the cockpit rather than the aircraft
    // moving — which is what makes checking your six work.
    this.targetQuaternion.copy(aircraft.orientation).multiply(NOSE_TO_CAMERA);
    if (this.lookYaw !== 0 || this.lookPitch !== 0) {
      this.lookEuler.set(this.lookPitch, this.lookYaw, 0);
      this.targetQuaternion.multiply(this.lookRotation.setFromEuler(this.lookEuler));
    }
    this.camera.quaternion.slerp(this.targetQuaternion, approachFactor(18, dt));
    this.positionVelocity.set(0, 0, 0);
  }

  /**
   * Swing a mode's framing offset around the aircraft by the free-look angles.
   *
   * Worked in spherical coordinates rather than as a rotation, because the two
   * are not equivalent here. Rotating the offset by the pitch angle composes
   * that angle with whatever elevation the mode's framing already had — the
   * chase shot sits about 14° above the aircraft, so a 77° limit reached only
   * 63° of true elevation and the orbit was a band around the waist that could
   * never get above or below the aeroplane.
   *
   * Setting the elevation instead makes `lookPitch` mean exactly what the
   * player expects — the angle they are viewing from — and lets the clamp be a
   * genuine "just short of straight down". Yaw is about world up, so the view
   * does not tumble when the aircraft rolls.
   */
  private applyLook(offset: THREE.Vector3): void {
    if (this.lookYaw === 0 && this.lookPitch === 0) return;

    const radius = offset.length();
    if (radius < 1e-5) return;

    // Decompose the mode's own framing into azimuth and elevation…
    const horizontal = Math.hypot(offset.x, offset.z);
    const baseAzimuth = Math.atan2(offset.x, offset.z);
    const baseElevation = Math.atan2(offset.y, horizontal);

    // …add the player's look, clamping the elevation short of both poles so
    // the view never crosses over and inverts…
    const azimuth = baseAzimuth + this.lookYaw;
    const requested = baseElevation + this.lookPitch;
    const elevation = THREE.MathUtils.clamp(
      requested,
      -MAX_LOOK_ELEVATION,
      MAX_LOOK_ELEVATION
    );
    // Anti-windup. Without this the accumulator keeps climbing past the limit
    // while the view stands still, and the player then has to drag all the
    // way back through the surplus before anything moves — which feels like
    // the control has stuck.
    this.lookPitch += elevation - requested;

    // …and rebuild. Radius is preserved exactly, so looking around never
    // changes how large the aircraft is in frame.
    const cosElevation = Math.cos(elevation);
    offset.set(
      Math.sin(azimuth) * cosElevation * radius,
      Math.sin(elevation) * radius,
      Math.cos(azimuth) * cosElevation * radius
    );
  }

  /**
   * The Zen cinematic camera.
   *
   * A stabilised arc behind and around the aircraft that sways side to side and
   * breathes in and out on slow, out-of-phase sines, so it is always moving but
   * never jittery — and always framing the jet, so a roll or a low pass is shot
   * rather than merely followed. Free-look still nudges the azimuth and height,
   * and the wheel still sets the distance, so the player is never locked out.
   */
  private updateZenCinematic(aircraft: Aircraft, dt: number, altitudeAGL: number): void {
    this.zenTime += dt;
    const size = aircraft.visualSpan;
    this.trackFrame(aircraft, dt, FRAME_TRACK_RATE * 0.6);
    const t = this.zenTime;

    // ── Keep the takeoff straight ───────────────────────────────────────────
    // The cinematic sway and breathing are what make Zen read as film, but on
    // the runway they swing the camera off to one side and the departure looks
    // like it is banking away down the centreline. Fade every oscillation in
    // with altitude so the ground roll and the initial climb sit directly
    // astern, aligned with the nose, and the film-camera drift only arrives
    // once the aircraft is comfortably airborne.
    const airborne = THREE.MathUtils.smoothstep(altitudeAGL, 20, 240);

    // Behind the aircraft's (lagged) heading, swaying slowly around it.
    const heading = Math.atan2(this.frameForward.x, this.frameForward.z);
    const azimuth = heading + Math.PI + Math.sin(t * 0.11) * 1.1 * airborne;
    // Sit close to the airframe — a following film camera, not a distant
    // observer. The old 2.5-span standoff read as "very far off"; this keeps the
    // jet large in frame while the slow arc still gives the shot its motion.
    const distance = 1.7 * size * this.zoom * (1 + 0.18 * Math.sin(t * 0.05) * airborne);
    const height = (0.4 + 0.22 * Math.sin(t * 0.07 + 1) * airborne) * size;

    this.offset.set(Math.sin(azimuth) * distance, height, Math.cos(azimuth) * distance);
    // Free-look rides on top through the same spherical decomposition Chase and
    // Orbit use, so Zen gives a full 360° orbit and full over/under tilt too —
    // not just a height nudge — while the cinematic sway keeps breathing under it.
    const freeLookActive = Math.abs(this.lookYaw) > 1e-5 || Math.abs(this.lookPitch) > 1e-5;
    this.applyLook(this.offset);
    this.desiredPosition.copy(aircraft.position).add(this.offset);
    this.springTo(this.camera.position, this.desiredPosition, 2.6, dt);

    // A stabilised, world-level horizon — cinematic, not welded to the airframe.
    this.cameraUp.lerp(WORLD_UP, approachFactor(4, dt)).normalize();
    this.camera.up.copy(this.cameraUp);

    // Lead slightly and reveal more ground with altitude, as the chase does.
    // Once the view has been swung away, aim straight at the aeroplane so it
    // stays framed while orbiting round the nose, rather than the lead pointing
    // the camera off into empty sky.
    const lead = freeLookActive ? 0 : 0.6 * size;
    const altitudeReveal = THREE.MathUtils.smoothstep(altitudeAGL, 2_500, 45_000);
    this.lookTarget.copy(aircraft.position).addScaledVector(this.frameForward, lead);
    if (!freeLookActive) {
      this.lookTarget.y += THREE.MathUtils.lerp(0.15, -0.2, altitudeReveal) * size;
    }
    // Aircraft-relative, for the reason set out on `lookOffset`: Zen's aim rate
    // is the slowest in the class, so a world-space filter here trailed furthest
    // and modulated hardest with the frame time.
    this.composeLook(aircraft.position, freeLookActive ? 8 : 3, dt);
    this.camera.lookAt(this.smoothedLook);
  }

  private updateOrbit(aircraft: Aircraft, dt: number): void {
    const size = aircraft.visualSpan;
    this.orbitAngle += dt * 0.28;
    const radius = 1.55 * size * this.zoom;
    // Base framing: the automatic sweep, slightly above the aircraft. Free-look
    // then rides on top through the same spherical decomposition Chase uses, so
    // dragging spins a full 360° around and tilts all the way over and under —
    // consistent with every other mode — instead of only nudging the height.
    const baseElevation = Math.atan2(0.8, 1.55);
    const cosBase = Math.cos(baseElevation);
    this.offset.set(
      Math.sin(this.orbitAngle) * radius * cosBase,
      Math.sin(baseElevation) * radius,
      Math.cos(this.orbitAngle) * radius * cosBase
    );
    this.applyLook(this.offset);
    this.desiredPosition.copy(aircraft.position).add(this.offset);
    this.springTo(this.camera.position, this.desiredPosition, 5, dt);
    this.cameraUp.set(0, 1, 0);
    this.camera.up.set(0, 1, 0);
    // Orbit view must rotate the camera around a screen-locked aircraft. A
    // smoothed target made the aircraft slide and then snap back to centre.
    this.lookTarget.copy(aircraft.position);
    // Through the same path as every other mode, at rate zero, so the shared aim
    // state is never left holding a value from whichever mode ran last.
    this.composeLook(aircraft.position, 0, dt);
    this.camera.lookAt(this.smoothedLook);
  }
}
