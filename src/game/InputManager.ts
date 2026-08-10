import {
  ANALOG_DEADZONE,
  ControlShaper,
  applyDeadzone,
  type ShapedAxis
} from "../aircraft/ControlShaper";
import { approach } from "../utils/smoothing";

export interface ControlState {
  /** -1 (nose down) .. 1 (nose up), after command shaping. */
  pitch: number;
  /** -1 (roll left) .. 1 (roll right), after command shaping. */
  roll: number;
  /**
   * -1 (left rudder) .. 1 (right rudder), after command shaping.
   *
   * Q/E, and nothing else. This is a rudder pedal: it commands yaw and only yaw.
   * It does not set a bank target, a pitch demand, a heading or a coordinated
   * turn — see `turn` for the control that does.
   */
  yaw: number;
  /**
   * -1 (turn left) .. 1 (turn right): the A/D fighter-steering demand.
   *
   * Not an axis of the aeroplane. This is *intent* — "steer the fighter this
   * way" — which `TurnDirector` converts into a bank target, a load factor and
   * the yaw coordination that goes with them. It composes with everything else:
   * a pilot can hold D and still add their own pitch, roll and rudder on top.
   */
  turn: number;
  /** -1 .. 1 continuous throttle axis. */
  throttle: number;
  /**
   * B, held.
   *
   * On the ground: wheel brakes. Airborne on its own: a speed-brake request.
   * Airborne together with a manoeuvre demand: the Tactical Break modifier. What
   * it never is, is a scripted manoeuvre — see `TacticalBreak`.
   */
  brake: boolean;
  /** Afterburner, held. Also drives the throttle to full while it is down. */
  afterburner: boolean;
  /**
   * -1..1 persistent pitch trim. Assisted and Realistic law trim themselves, so
   * this is a bias on top; Direct law makes it the only trim there is.
   */
  pitchTrim: number;
  /** Held: momentary Direct law, however the control-law selector is set. */
  directLaw: boolean;
  gearToggle: boolean;
  cameraToggle: boolean;
  pauseToggle: boolean;
  resetRequest: boolean;
  /** One-shot: step the control law Assisted → Realistic → Direct → Assisted. */
  lawCycle: boolean;
  /** One-shot pilot-triggered pressure-wave / air-pocket effect. */
  shockwaveTrigger: boolean;

  /**
   * Free-look delta accumulated since the last sample, in pixels.
   *
   * Consumed each frame, so a slow frame that gathers several pointer events
   * still pans exactly as far as the hand actually moved rather than dropping
   * everything but the last event.
   */
  lookX: number;
  lookY: number;
  /** Wheel delta since the last sample; positive pulls the camera back. */
  zoom: number;
  /** True while the pointer is captured and free-look is live. */
  pointerLocked: boolean;

  /** Raw, unshaped stick demands — the top of the telemetry chain. */
  raw: { pitch: number; roll: number; yaw: number; turn: number };
  /** Virtual stick position after filtering, before the expo curve. */
  filtered: { pitch: number; roll: number; yaw: number; turn: number };
  /** True while the demand came from a gamepad/stick rather than a key. */
  analog: boolean;
  /**
   * Always null.
   *
   * Retained so the HUD's stick indicator keeps compiling; mouse flight was
   * removed because the same drag both looked around and steered. See `sample`.
   */
  virtualStick: { x: number; y: number } | null;
}

type TouchAction =
  | "throttleUp"
  | "throttleDown"
  | "afterburner"
  | "direct"
  | "turnLeft"
  | "turnRight"
  | "brake"
  | "gear"
  | "camera"
  | "shockwave"
  | "pause";

const empty: ControlState = {
  pitch: 0,
  roll: 0,
  yaw: 0,
  turn: 0,
  throttle: 0,
  pitchTrim: 0,
  brake: false,
  afterburner: false,
  directLaw: false,
  gearToggle: false,
  cameraToggle: false,
  pauseToggle: false,
  resetRequest: false,
  lawCycle: false,
  shockwaveTrigger: false,
  lookX: 0,
  lookY: 0,
  zoom: 0,
  pointerLocked: false,
  raw: { pitch: 0, roll: 0, yaw: 0, turn: 0 },
  filtered: { pitch: 0, roll: 0, yaw: 0, turn: 0 },
  analog: false,
  virtualStick: null
};

/**
 * Marks a subtree as belonging to the interface rather than to the world.
 *
 * Put it on any element a player is meant to press, drag or draw on. Ownership
 * is inherited, so a panel carries its own sliders, knobs and labels with it and
 * none of them has to opt in individually — which is exactly the sort of thing
 * that gets forgotten and quietly reopens the bug.
 */
export const UI_POINTER_ATTRIBUTE = "data-jl-ui";

/**
 * Whether a press should be offered to the camera.
 *
 * Duck-typed on purpose: the rule is a decision about ancestry, and nothing
 * about it needs a browser to evaluate. It is true only for a press that landed
 * inside the world surface and *not* inside a marked interface subtree.
 */
export function pointerBelongsToWorld(target: unknown, surface: unknown): boolean {
  if (!target || !surface) return false;
  const root = surface as { contains?: (other: unknown) => boolean };
  if (typeof root.contains !== "function" || !root.contains(target)) return false;
  const node = target as { closest?: (selector: string) => unknown };
  if (typeof node.closest !== "function") return false;
  return node.closest(`[${UI_POINTER_ATTRIBUTE}]`) === null;
}

interface OwnedPointer {
  x: number;
  y: number;
  /**
   * True when this pointer reports its own travel and needs no pointer lock.
   *
   * Touch and pen do; a mouse only produces unbounded travel while the lock is
   * held. The distinction matters because pointer lock does not exist on a
   * phone, and dropping every pointer when the request fails would leave mobile
   * unable to look around at all.
   */
  measured: boolean;
}

/**
 * Who owns a press, and therefore who gets to move the view.
 *
 * The desktop version of this defect — one drag that both looked around and
 * flew the aeroplane — was fixed by removing mouse flight outright. The same
 * class of bug returns on a touchscreen unless ownership is explicit, because
 * there the stick and the camera are fingers on the same glass. The rule this
 * enforces is simply: whichever region a press *starts* in owns it until it
 * lifts, and everything else receives nothing at all.
 *
 * Deltas, never levels. A drained accumulator is empty, so a view cannot keep
 * panning after the hand has stopped.
 */
export class PointerLookRouter {
  private readonly owned = new Map<number, OwnedPointer>();
  private accumulatedX = 0;
  private accumulatedY = 0;

  /** Take ownership of a press that landed on the world. */
  claim(pointerId: number, x: number, y: number, measured: boolean): void {
    this.owned.set(pointerId, { x, y, measured });
  }

  owns(pointerId: number): boolean {
    return this.owned.has(pointerId);
  }

  /** True while at least one owned pointer is still down. */
  get looking(): boolean {
    return this.owned.size > 0;
  }

  get ownedCount(): number {
    return this.owned.size;
  }

  /**
   * Report where an owned pointer now is. Unowned pointers are ignored
   * entirely, however far they travel — that is the finger on the stick.
   */
  move(pointerId: number, x: number, y: number): void {
    const pointer = this.owned.get(pointerId);
    if (!pointer) return;
    this.accumulatedX += x - pointer.x;
    this.accumulatedY += y - pointer.y;
    pointer.x = x;
    pointer.y = y;
  }

  /** @returns True once the last owned pointer has lifted. */
  release(pointerId: number): boolean {
    if (!this.owned.delete(pointerId)) return this.owned.size === 0;
    if (this.owned.size === 0) {
      // Drop travel gathered on the release frame: the hand has stopped, so the
      // view must stop with it rather than coasting.
      this.accumulatedX = 0;
      this.accumulatedY = 0;
      return true;
    }
    return false;
  }

  /** Pointer lock was refused or lost — keep only what can still be tracked. */
  dropUnmeasured(): void {
    for (const [id, pointer] of this.owned) {
      if (!pointer.measured) this.owned.delete(id);
    }
    if (this.owned.size === 0) {
      this.accumulatedX = 0;
      this.accumulatedY = 0;
    }
  }

  /** Focus loss, pause, respawn: forget every press and every pixel of travel. */
  clear(): void {
    this.owned.clear();
    this.accumulatedX = 0;
    this.accumulatedY = 0;
  }

  /** Read the accumulated travel and zero it. */
  drain(out: { x: number; y: number } = { x: 0, y: 0 }): { x: number; y: number } {
    out.x = this.accumulatedX;
    out.y = this.accumulatedY;
    this.accumulatedX = 0;
    this.accumulatedY = 0;
    return out;
  }
}

/**
 * Translate browser wheel events into camera gestures.
 *
 * Browsers expose both a physical mouse wheel and trackpad scrolling through
 * `WheelEvent`. Trackpads normally send small pixel deltas (and horizontal
 * deltas), while stepped wheels send line deltas or large vertical ticks.
 * Pinch gestures are explicitly marked with ctrl/meta by the browser.
 */
export function resolveWheelCameraInput(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  pinch: boolean
): { lookX: number; lookY: number; zoom: number } {
  // Every scroll gesture is a zoom, and nothing else.
  //
  // Two-finger pan used to orbit the camera, which on a trackpad meant the
  // view swung around the aircraft whenever a hand brushed the pad. From
  // inside the cockpit that is indistinguishable from the aeroplane itself
  // rotating — "it is turning in a circle on the tarmac" — and it happened
  // without the player having asked for anything. Orbiting is now a
  // deliberate drag (see `onPointerMove`), and a scroll only ever changes how
  // far away the shot sits, which is what a scroll means everywhere else.
  void deltaX;
  void deltaMode;
  void pinch;
  return { lookX: 0, lookY: 0, zoom: deltaY };
}

/**
 * The attitude keys.
 *
 * Four independent demands, all live at once:
 *
 * ```
 *   ↑ / ↓   pure pitch          — nose up / down
 *   ← / →   pure roll           — bank left / right
 *   Q / E   pure rudder         — yaw left / right
 *   A / D   fighter steering    — "turn the aeroplane this way"
 * ```
 *
 * ## Why A/D and Q/E are no longer the same thing
 *
 * They used to be aliases: both were the rudder, so a keyboard with four
 * lateral keys offered two lateral controls, one of which was hidden. That left
 * the game with no answer to the single most common thing a player wants to do
 * — *turn* — other than "bank with → and then remember to pull with ↑". A
 * beginner banks, sees the aeroplane roll, does not pull, and the nose never
 * comes round: the aircraft looks like it is turning and is in fact flying
 * straight ahead on its side.
 *
 * So the four keys are now four different intentions. Arrows and Q/E are the
 * three *axes of the aeroplane* and command nothing but themselves. A/D is the
 * one control that is not an axis at all: it states an outcome, and
 * `TurnDirector` works out the bank, load factor and coordination that would
 * produce it — subject entirely to what the aircraft can actually do from the
 * state it is in.
 *
 * Nothing here is exclusive. `Right + Up + E` is roll, pull and right rudder
 * simultaneously; `D + Up` is a commanded turn with the pilot adding their own
 * pull on top. There are no modes and no combinations reserved for a named
 * manoeuvre.
 *
 * ## Why W/S are deliberately absent here
 *
 * W/S used to be throttle on the ground and pitch in the air, switched on a
 * `onGround` flag. That switch happened at the exact moment of liftoff, while
 * the player was still holding W to accelerate — so the key they were holding
 * for thrust silently became full nose-up, and the aircraft departed into a
 * climb nobody commanded. (Observed: 37 000 ft at +46 000 ft/min, still
 * climbing.) There is no way for a player to discover that, because the HUD
 * legend says "W/S Throttle" the whole time.
 *
 * One key, one job, in every flight regime: W/S is thrust, arrows are pitch.
 * Nothing here depends on whether the wheels are down, which is the point.
 */
export function resolveKeyboardAttitude(keys: ReadonlySet<string>): {
  pitch: number;
  roll: number;
  yaw: number;
  turn: number;
} {
  return {
    pitch: (keys.has("ArrowUp") ? 1 : 0) + (keys.has("ArrowDown") ? -1 : 0),
    roll: (keys.has("ArrowRight") ? 1 : 0) + (keys.has("ArrowLeft") ? -1 : 0),
    // Rudder pedals. Q is left, E is right, and neither does anything else.
    yaw: (keys.has("KeyE") ? 1 : 0) + (keys.has("KeyQ") ? -1 : 0),
    // Fighter steering. Not rudder, not aileron, not a heading command.
    turn: (keys.has("KeyD") ? 1 : 0) + (keys.has("KeyA") ? -1 : 0)
  };
}

/**
 * Throttle lever position demand, −1 (closing) .. 1 (opening).
 *
 * W = accelerate, S = decelerate, on the runway and in the air alike. This is
 * what the HUD legend promises and what every player assumes from a keyboard;
 * see `resolveKeyboardAttitude` for what happened when it was only true on the
 * ground. +/−/PageUp/PageDown are the same lever for players who prefer them.
 */
export function resolveKeyboardThrottle(keys: ReadonlySet<string>): number {
  const up = keys.has("Equal") || keys.has("NumpadAdd") || keys.has("PageUp") ? 1 : 0;
  const down = keys.has("Minus") || keys.has("NumpadSubtract") || keys.has("PageDown") ? 1 : 0;
  const wUp = keys.has("KeyW") ? 1 : 0;
  const sDown = keys.has("KeyS") ? 1 : 0;
  return up + wUp - down - sDown;
}

/**
 * Whether a latched reheat survives the current throttle command.
 *
 * On a real quadrant reheat sits *past* the top of the throttle travel: you
 * cannot pull the lever back and stay in it. Modelling that fixes a bug players
 * hit constantly and had no way to diagnose.
 *
 * Reheat latches on a key press, and lighting it adds a standing +1 to the
 * throttle demand so that Space alone means "full power". S contributes −1.
 * Those cancelled exactly, so once the burner had been lit — one press, at any
 * point in the flight — the throttle key silently stopped working and the lever
 * froze wherever it was. Nothing in the HUD said why, and the fix was the one
 * thing nobody would guess: press Space again first.
 *
 * Only the keyboard latch needs this. A gamepad or touch burner button is held
 * rather than latched, so releasing it is already the obvious way out.
 */
export function retainAfterburnerLatch(latched: boolean, keyboardThrottle: number): boolean {
  return latched && keyboardThrottle >= 0;
}

/** Keys we swallow so the page never scrolls mid-flight. */
const SWALLOWED = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Space",
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyQ",
  "KeyE",
  "KeyX"
]);

/**
 * Control scheme
 * ──────────────
 *   W / S            throttle up / down — on the runway and in the air
 *   ↑ / ↓            pitch — nose up / down (pure axis)
 *   ← / →            roll — bank left / right (pure axis)
 *   Q / E            rudder — yaw left / right (pure axis)
 *   A / D            fighter steering — turn the aircraft left / right
 *   + / −            throttle up / down (also PageUp / PageDown)
 *   Space            afterburner on / off — also drives the throttle to full
 *   Shift            momentary Direct law
 *   L                cycle control law: Assisted → Realistic → Direct
 *   , / .            pitch trim wheel · T resets it
 *   B                speed brake / wheel brakes · Tactical Break modifier
 *   X                pressure wave / air-pocket effect
 *   G / C / R / P    gear, camera, restart, pause
 *   Mouse                 camera only — drag to look, wheel to zoom. The mouse
 *                         never flies the aircraft: no pointer movement reaches
 *                         pitch, roll, yaw, turn or trim
 *   Pinch / mouse wheel   camera distance
 *
 * Every axis is available at once, so the aircraft can be flown on all six
 * degrees of freedom the way a modern combat sim expects.
 */
export class InputManager {
  private readonly keys = new Set<string>();
  private readonly oneShot = new Set<string>();
  /** Accumulated trim-wheel position, persists between frames. */
  private pitchTrim = 0;
  private touchPitch = 0;
  private touchRoll = 0;
  /**
   * What the touch stick's horizontal axis *means* right now.
   *
   * The same thumb, two different statements — and this is the critical
   * difference between the three mobile control systems:
   *
   *  - `"trajectory"` (Assisted): stick X is horizontal trajectory curvature,
   *    fed to the `turn` channel. Move the thumb where you want to go.
   *  - `"attitude"` (Realistic / Direct): stick X is roll. The pilot banks and
   *    pulls, exactly as an analogue fighter stick would.
   *
   * The vertical axis is pitch in both — in Assisted the control law interprets
   * it as protected flight-path bending, in the manual laws as pitch/load — so
   * only X reroutes. Set by the Game from the active control law; the input
   * layer itself never decides what a law means.
   */
  private touchStickMode: "trajectory" | "attitude" = "trajectory";
  private readonly touchButtons = new Set<TouchAction>();

  /**
   * Turns keys into a virtual stick; see `ControlShaper` for why a binary key
   * cannot be handed to a flight-control law directly.
   */
  private readonly shaper = new ControlShaper();
  /** 0..1 crossfade toward the manoeuvre law's faster stick profile. */
  private directShape = 0;
  /** Smoothed throttle lever, so the engine is not commanded in steps either. */
  private throttleLever = 0;

  /** Free-look and zoom deltas, accumulated between samples. */
  private lookX = 0;
  private lookY = 0;
  private zoom = 0;
  private locked = false;

  /**
   * Which presses the camera owns.
   *
   * A press that starts on a marked interface subtree — the touch stick, a
   * slider, a drawing overlay — is never offered here, so it can never move the
   * view. See `pointerBelongsToWorld`.
   */
  private readonly lookRouter = new PointerLookRouter();
  /**
   * Synthetic cursor position for a pointer-locked mouse.
   *
   * Under pointer lock there is no meaningful `clientX/Y` — the cursor does not
   * move — so the unbounded `movementX/Y` stream is integrated into a running
   * position and handed to the router, which then measures travel the same way
   * for every device.
   */
  private lockedX = 0;
  private lockedY = 0;
  /** Reused by `sample`; the input path allocates nothing per frame. */
  private readonly lookDrain = { x: 0, y: 0 };
  /** Reheat latch — Space toggles it rather than having to be held. */
  private afterburnerLatched = false;

  /**
   * @param surface The canvas free-look captures the pointer on. Optional so
   *   menus and tests can construct an input manager without a renderer.
   */
  constructor(private readonly surface?: HTMLElement) {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.clear);
    window.addEventListener("jla-touch-stick", this.onTouchStick as EventListener);
    window.addEventListener("jla-touch-action", this.onTouchAction as EventListener);

    if (surface) {
      surface.addEventListener("pointerdown", this.onPointerDown);
      surface.addEventListener("contextmenu", this.onContextMenu);
      surface.addEventListener("wheel", this.onWheel, { passive: false });
      document.addEventListener("pointerlockchange", this.onPointerLockChange);
      document.addEventListener("mousemove", this.onLockedMouseMove);
      // On the whole document so a drag that leaves the canvas keeps working and
      // a release outside it still ends the gesture.
      document.addEventListener("pointermove", this.onPointerMove);
      document.addEventListener("pointerup", this.onPointerUp);
      document.addEventListener("pointercancel", this.onPointerUp);
    }
  }

  dispose(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.clear);
    window.removeEventListener("jla-touch-stick", this.onTouchStick as EventListener);
    window.removeEventListener("jla-touch-action", this.onTouchAction as EventListener);

    if (this.surface) {
      this.surface.removeEventListener("pointerdown", this.onPointerDown);
      this.surface.removeEventListener("contextmenu", this.onContextMenu);
      this.surface.removeEventListener("wheel", this.onWheel);
      document.removeEventListener("pointerlockchange", this.onPointerLockChange);
      document.removeEventListener("mousemove", this.onLockedMouseMove);
      document.removeEventListener("pointermove", this.onPointerMove);
      document.removeEventListener("pointerup", this.onPointerUp);
      document.removeEventListener("pointercancel", this.onPointerUp);
      if (document.pointerLockElement === this.surface) document.exitPointerLock();
    }
  }

  /** Release the pointer, e.g. when the game pauses or a menu opens. */
  releasePointer(): void {
    if (this.surface && document.pointerLockElement === this.surface) {
      document.exitPointerLock();
    }
  }


  /** Drop every held key and the stick state — pause, respawn, focus loss. */
  reset(): void {
    this.clear();
    this.shaper.reset();
    this.throttleLever = 0;
    // A respawn starts cold, not with the burner still latched from last time.
    this.afterburnerLatched = false;
  }

  /**
   * Tell the stick what its horizontal axis means; see `touchStickMode`.
   *
   * Called by the Game whenever the effective control law changes. Idempotent
   * and cheap, so calling it every frame is fine.
   */
  setTouchStickMode(mode: "trajectory" | "attitude"): void {
    this.touchStickMode = mode;
  }

  /** Shaped state of one axis, for the development telemetry panel. */
  axis(name: "pitch" | "roll" | "yaw" | "turn"): ShapedAxis {
    return this.shaper.read(name);
  }

  /**
   * Read the controls for this frame.
   *
   * `dt` drives the stick shaping. It is optional so a caller that only wants
   * the button state (menus, tests) can omit it and get the raw axes.
   */
  sample(dt?: number): ControlState {
    const controls: ControlState = {
      ...empty,
      raw: { pitch: 0, roll: 0, yaw: 0, turn: 0 },
      filtered: { pitch: 0, roll: 0, yaw: 0, turn: 0 }
    };

    const keyboard = resolveKeyboardAttitude(this.keys);
    const stickSteers = this.touchStickMode === "trajectory";
    let rawPitch = keyboard.pitch + this.touchPitch;
    let rawRoll = keyboard.roll + (stickSteers ? 0 : this.touchRoll);
    let rawYaw = keyboard.yaw;
    let rawTurn = keyboard.turn
      + (stickSteers ? this.touchRoll : 0)
      + (this.touchButtons.has("turnRight") ? 1 : 0)
      + (this.touchButtons.has("turnLeft") ? -1 : 0);
    let throttleDemand = resolveKeyboardThrottle(this.keys)
      + (this.touchButtons.has("throttleUp") ? 1 : 0)
      + (this.touchButtons.has("throttleDown") ? -1 : 0);

    // ── The mouse does not fly the aircraft ──────────────────────────────────
    // There used to be a mouse-flight mode here in which dragging the pointer
    // deflected a virtual stick. It is gone, deliberately and in every mode.
    //
    // The problem was not that it flew badly — it was that the *same gesture*
    // both looked around and steered, so a player dragging to see where they
    // were going rolled and pitched the aeroplane while doing it, and could not
    // tell which of the two was happening. A camera control that silently
    // commands the flight surfaces is not a control scheme, it is a bug the
    // player has to work around. The mouse now moves the camera and nothing
    // else; the aircraft is flown from the keyboard, a gamepad or the touch
    // stick, all of which say what they do.

    // A gamepad, if one is plugged in, overrides nothing — it adds, so a player
    // can use both — but it does mark the frame analogue so the stick filter
    // stops pretending the demand came from a key.
    const pad = this.readGamepad();
    if (pad) {
      rawPitch += pad.pitch;
      rawRoll += pad.roll;
      rawYaw += pad.yaw;
      rawTurn += pad.turn;
      throttleDemand += pad.throttle;
    }
    // A touch stick reports a continuous position too, so it gets the light
    // analogue filter rather than the heavy keyboard one.
    const touchDeflected = Math.abs(this.touchPitch) + Math.abs(this.touchRoll) > 0;
    const analog = Boolean(pad?.active) || touchDeflected;

    rawPitch = clamp(rawPitch);
    rawRoll = clamp(rawRoll);
    rawYaw = clamp(rawYaw);
    rawTurn = clamp(rawTurn);

    // Sampled before the stick is shaped, because it changes *how* it is shaped.
    // Shift is a held state, never a toggle: the manoeuvre law is somewhere the
    // pilot goes for a manoeuvre and comes straight back from.
    const directHeld =
      this.has("ShiftLeft")
      || this.has("ShiftRight")
      || this.touchButtons.has("direct")
      || (pad?.directLaw ?? false);
    if (dt !== undefined && dt > 0) {
      // Ramped on the same ~0.15 s the control law engages over, so the stick
      // and the law arrive together instead of one leading the other.
      const step = dt / 0.15;
      this.directShape = directHeld
        ? Math.min(1, this.directShape + step)
        : Math.max(0, this.directShape - step);
    }

    if (dt !== undefined && dt > 0) {
      // The manoeuvre law gets a faster, less filtered virtual stick — see
      // `DIRECT_KEYBOARD_SHAPE`. Driven by the same held signal that engages the
      // law, so the stick quickens as the mode comes in rather than a frame
      // before or after it.
      const directShape = this.directShape;
      const pitch = this.shaper.update("pitch", rawPitch, dt, analog, directShape);
      const roll = this.shaper.update("roll", rawRoll, dt, analog, directShape);
      const yaw = this.shaper.update("yaw", rawYaw, dt, analog, directShape);
      const turn = this.shaper.update("turn", rawTurn, dt, analog, directShape);
      controls.pitch = pitch.command;
      controls.roll = roll.command;
      controls.yaw = yaw.command;
      controls.turn = turn.command;
      controls.filtered = {
        pitch: pitch.filtered,
        roll: roll.filtered,
        yaw: yaw.filtered,
        turn: turn.filtered
      };
    } else {
      controls.pitch = rawPitch;
      controls.roll = rawRoll;
      controls.yaw = rawYaw;
      controls.turn = rawTurn;
      controls.filtered = { pitch: rawPitch, roll: rawRoll, yaw: rawYaw, turn: rawTurn };
    }
    controls.raw = { pitch: rawPitch, roll: rawRoll, yaw: rawYaw, turn: rawTurn };
    controls.analog = analog;
    controls.virtualStick = null;

    // ── Reheat: latching, not held ──────────────────────────────────────────
    // Accelerating an F-22 from Mach 1 to Mach 2 takes the better part of a
    // minute, and a climb to the altitude where it can do that takes longer
    // still. Requiring the key to be held for all of it is a finger cramp, and
    // — worse — a player who lets go to do anything else silently drops back
    // to military power, which cannot pass Mach 1 at low level. That is what
    // "full throttle and it still will not go supersonic" turns out to be.
    //
    // So Space latches: press once for reheat, press again for military. The
    // HUD already shows the spool percentage, so the state is never hidden.
    // Gamepad and touch stay momentary, because a physical button under a
    // thumb is a different gesture from a key on a keyboard.
    if (this.consume("Space")) this.afterburnerLatched = !this.afterburnerLatched;

    // Closing the throttle takes the burner out with it; see the function.
    this.afterburnerLatched = retainAfterburnerLatch(
      this.afterburnerLatched,
      resolveKeyboardThrottle(this.keys)
    );

    controls.afterburner = this.afterburnerLatched
      || this.touchButtons.has("afterburner")
      || (pad?.afterburner ?? false);

    // Reheat is the one control a first-time player will find on their own, so
    // it has to do the obvious thing: full power. Holding it drives the lever up
    // as well as lighting the burner, which is what "Space makes the aircraft
    // accelerate aggressively" has to mean when the throttle keys have not been
    // discovered yet. The lever stays where it got to on release, so this never
    // fights a pilot who is flying the throttle deliberately.
    if (controls.afterburner) throttleDemand += 1;

    // The lever itself is smoothed. An engine commanded in steps spools in
    // steps, and the exhaust visuals read straight off that spool state.
    const throttleTarget = clamp(throttleDemand);
    if (dt !== undefined && dt > 0) {
      this.throttleLever = approach(this.throttleLever, throttleTarget, 9, dt);
      if (Math.abs(this.throttleLever) < 0.002) this.throttleLever = 0;
    } else {
      this.throttleLever = throttleTarget;
    }
    controls.throttle = this.throttleLever;

    // Trim moves to the comma/period keys. Q/E are the rudder now, and the trim
    // wheel is something a pilot reaches for deliberately rather than under
    // their resting fingers.
    const trimRate = 0.9 * (dt ?? 1 / 60);
    if (this.has("Period")) this.pitchTrim += trimRate;
    if (this.has("Comma")) this.pitchTrim -= trimRate;
    if (this.consume("KeyT")) this.pitchTrim = 0;
    this.pitchTrim = clamp(this.pitchTrim);
    controls.pitchTrim = this.pitchTrim;

    controls.directLaw = directHeld;
    controls.brake =
      this.has("KeyB") || this.touchButtons.has("brake") || (pad?.brake ?? false);

    controls.gearToggle = this.consume("KeyG") || this.consumeTouch("gear") || (pad?.gear ?? false);
    controls.cameraToggle =
      this.consume("KeyC") || this.consumeTouch("camera") || (pad?.camera ?? false);
    controls.pauseToggle =
      this.consume("KeyP")
      || this.consume("Escape")
      || this.consumeTouch("pause")
      || (pad?.pause ?? false);
    controls.resetRequest = this.consume("KeyR");
    controls.lawCycle = this.consume("KeyL");
    controls.shockwaveTrigger = this.consume("KeyX") || this.consumeTouch("shockwave");
    if (controls.resetRequest) {
      this.pitchTrim = 0;
      this.shaper.reset();
      this.afterburnerLatched = false;
    }

    // Drain the look and zoom accumulators. These are deltas, not levels, so
    // they must be zeroed on read or the camera would keep panning forever
    // after the hand stopped moving. The look travel comes exclusively from
    // presses the router owns — a finger on the stick contributes nothing.
    const look = this.lookRouter.drain(this.lookDrain);
    controls.lookX = this.lookX + look.x;
    controls.lookY = this.lookY + look.y;
    controls.zoom = this.zoom;
    controls.pointerLocked = this.locked;
    this.lookX = 0;
    this.lookY = 0;
    this.zoom = 0;

    return controls;
  }

  /**
   * Read the first connected pad.
   *
   * `active` reports whether any *analogue* axis is actually deflected, which
   * is what decides whether this frame gets stick filtering or keyboard
   * filtering. A pad that is merely plugged in must not slacken the keyboard
   * shaping the player is relying on.
   */
  private readGamepad(): {
    pitch: number;
    roll: number;
    yaw: number;
    turn: number;
    throttle: number;
    active: boolean;
    afterburner: boolean;
    directLaw: boolean;
    brake: boolean;
    gear: boolean;
    camera: boolean;
    pause: boolean;
  } | null {
    const gamepad = navigator.getGamepads?.()[0];
    if (!gamepad) return null;

    const roll = applyDeadzone(gamepad.axes[0] ?? 0, ANALOG_DEADZONE);
    const pitch = -applyDeadzone(gamepad.axes[1] ?? 0, ANALOG_DEADZONE);
    const yaw = applyDeadzone(gamepad.axes[2] ?? 0, ANALOG_DEADZONE);
    const throttle = (gamepad.buttons[7]?.value ?? 0) - (gamepad.buttons[6]?.value ?? 0);
    // Fighter steering lands on the D-pad rather than stealing an existing axis:
    // the right stick stays the rudder it has always been, and the two controls
    // remain as independent on a pad as they are on the keyboard.
    const turn = (gamepad.buttons[15]?.pressed ? 1 : 0) - (gamepad.buttons[14]?.pressed ? 1 : 0);

    return {
      pitch,
      roll,
      yaw,
      turn,
      throttle,
      active: Math.abs(roll) + Math.abs(pitch) + Math.abs(yaw) > 0,
      afterburner: gamepad.buttons[0]?.pressed ?? false,
      directLaw: gamepad.buttons[2]?.pressed ?? false,
      brake: gamepad.buttons[4]?.pressed ?? false,
      gear: this.consumeGamepad(gamepad, 1),
      camera: this.consumeGamepad(gamepad, 3),
      pause: this.consumeGamepad(gamepad, 9)
    };
  }

  private has(code: string): boolean {
    return this.keys.has(code);
  }

  private consume(code: string): boolean {
    const key = `key:${code}`;
    if (!this.oneShot.has(key)) return false;
    this.oneShot.delete(key);
    return true;
  }

  private consumeTouch(action: TouchAction): boolean {
    const key = `touch:${action}`;
    if (!this.oneShot.has(key)) return false;
    this.oneShot.delete(key);
    return true;
  }

  private consumeGamepad(gamepad: Gamepad, button: number): boolean {
    const key = `pad:${button}`;
    if (!gamepad.buttons[button]?.pressed) {
      this.oneShot.delete(key);
      return false;
    }
    if (this.oneShot.has(key)) return false;
    this.oneShot.add(key);
    return true;
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.keys.has(event.code)) this.oneShot.add(`key:${event.code}`);
    this.keys.add(event.code);
    if (SWALLOWED.has(event.code)) event.preventDefault();
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly clear = (): void => {
    this.keys.clear();
    this.touchButtons.clear();
    this.touchPitch = 0;
    this.touchRoll = 0;
    this.lookX = 0;
    this.lookY = 0;
    this.zoom = 0;
    this.lookRouter.clear();
  };

  /**
   * Drag to look; nothing happens if you are not dragging, and nothing happens
   * at all if the press started on the interface.
   *
   * Free-look used to be *modeless*: one click captured the pointer and from
   * then on every scrap of mouse or trackpad movement orbited the camera. On a
   * laptop that means the view swings whenever a hand rests on the pad, and a
   * view swinging around a parked aeroplane is indistinguishable from the
   * aeroplane turning on the spot. Requiring a held press makes looking
   * something the player does on purpose, and matches every flight simulator
   * worth copying.
   *
   * The second half of the rule is ownership. A press that lands on the touch
   * stick, a slider or a drawing overlay is claimed by that overlay and is never
   * offered to the camera — so on a touchscreen one thumb can fly while another
   * looks, and neither contaminates the other. See `PointerLookRouter`.
   *
   * Pointer lock is requested for a mouse, and only for the duration of a drag,
   * because it is the only way to get unbounded `movementX/Y` — without it the
   * cursor reaches the edge of the window and the pan stops dead. It is never
   * requested for touch, where it does not exist and is not needed.
   */
  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.surface) return;
    const mouse = event.pointerType === "mouse" || event.pointerType === "";
    // Either mouse button drags the view. Nothing here touches the flight controls.
    if (mouse && event.button !== 0 && event.button !== 2) return;
    if (!pointerBelongsToWorld(event.target, this.surface)) return;

    if (mouse) {
      this.lockedX = 0;
      this.lockedY = 0;
      this.lookRouter.claim(event.pointerId, 0, 0, false);
      if (document.pointerLockElement !== this.surface) {
        // Rejects outright in an embedded frame that has not been granted the
        // feature. An unhandled rejection on every click is noise that buries
        // real errors, and free-look being unavailable is not a fault.
        void Promise.resolve(this.surface.requestPointerLock?.()).catch(() => undefined);
      }
      return;
    }

    // Touch and pen carry their own coordinates, so they need no lock and are
    // tracked directly.
    this.lookRouter.claim(event.pointerId, event.clientX, event.clientY, true);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.lookRouter.owns(event.pointerId)) return;
    const last = this.lookRouter.release(event.pointerId);
    if (last && this.surface && document.pointerLockElement === this.surface) {
      document.exitPointerLock();
    }
  };

  private readonly onContextMenu = (event: Event): void => {
    // Right-drag pans the view, so the context menu must not interrupt it.
    event.preventDefault();
  };

  private readonly onPointerLockChange = (): void => {
    this.locked = Boolean(this.surface) && document.pointerLockElement === this.surface;
    // Losing the lock only invalidates the pointers that depended on it. A touch
    // that is mid-drag is unaffected, which is what keeps mobile free-look alive
    // on a platform where the lock never existed.
    if (!this.locked) this.lookRouter.dropUnmeasured();
  };

  /** Pointer-locked mouse travel, integrated into a synthetic cursor position. */
  private readonly onLockedMouseMove = (event: MouseEvent): void => {
    if (!this.locked) return;
    const pointerId = (event as PointerEvent).pointerId ?? 1;
    if (!this.lookRouter.owns(pointerId)) return;
    this.lockedX += event.movementX;
    this.lockedY += event.movementY;
    this.lookRouter.move(pointerId, this.lockedX, this.lockedY);
  };

  /** Touch and pen travel, which is simply where the finger now is. */
  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" || event.pointerType === "") return;
    this.lookRouter.move(event.pointerId, event.clientX, event.clientY);
  };

  private readonly onWheel = (event: WheelEvent): void => {
    // The page must not scroll under the game, and a trackpad pinch arrives
    // here as a ctrl-wheel that would otherwise zoom the whole browser.
    event.preventDefault();
    const gesture = resolveWheelCameraInput(
      event.deltaX,
      event.deltaY,
      event.deltaMode,
      event.ctrlKey || event.metaKey
    );
    this.lookX += gesture.lookX;
    this.lookY += gesture.lookY;
    this.zoom += gesture.zoom;
  };

  private readonly onTouchStick = (event: CustomEvent<{ x: number; y: number }>): void => {
    this.touchRoll = event.detail.x;
    this.touchPitch = -event.detail.y;
  };

  private readonly onTouchAction = (
    event: CustomEvent<{ action: TouchAction; pressed: boolean }>
  ): void => {
    if (event.detail.pressed) {
      this.touchButtons.add(event.detail.action);
      this.oneShot.add(`touch:${event.detail.action}`);
    } else {
      this.touchButtons.delete(event.detail.action);
    }
  };
}

function clamp(value: number): number {
  return Math.max(-1, Math.min(1, value));
}
