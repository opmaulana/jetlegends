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
  /** -1 .. 1 rudder command, after command shaping. */
  yaw: number;
  /** -1 .. 1 continuous throttle axis. */
  throttle: number;
  /** Wheel brakes / airbrake. */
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
  raw: { pitch: number; roll: number; yaw: number };
  /** Virtual stick position after filtering, before the expo curve. */
  filtered: { pitch: number; roll: number; yaw: number };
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
  | "gear"
  | "camera"
  | "shockwave"
  | "pause";

const empty: ControlState = {
  pitch: 0,
  roll: 0,
  yaw: 0,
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
  raw: { pitch: 0, roll: 0, yaw: 0 },
  filtered: { pitch: 0, roll: 0, yaw: 0 },
  analog: false,
  virtualStick: null
};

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
 * The two hands do different jobs, which is how a real cockpit is laid out and
 * why the keys are split this way:
 *
 * ```
 *   left hand           right hand
 *   ─────────           ──────────
 *   W / S   throttle    ↑ / ↓   pitch
 *   A / D   rudder      ← / →   roll
 * ```
 *
 * A/D used to be a second copy of ←/→, so half the keyboard did nothing the
 * other half did not already do and the rudder was stranded on Q/E where
 * nobody found it. Now the left hand flies the engine and the feet, the right
 * hand flies the stick. Q/E stay live as rudder aliases for anyone who has
 * already learned them.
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
} {
  return {
    pitch: (keys.has("ArrowUp") ? 1 : 0) + (keys.has("ArrowDown") ? -1 : 0),
    roll: (keys.has("ArrowRight") ? 1 : 0) + (keys.has("ArrowLeft") ? -1 : 0),
    yaw:
      (keys.has("KeyD") || keys.has("KeyE") ? 1 : 0)
      + (keys.has("KeyA") || keys.has("KeyQ") ? -1 : 0)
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
 *   A / D            rudder — yaw left / right (Q / E alias)
 *   ↑ / ↓            pitch — nose up / down
 *   ← / →            roll — bank left / right
 *   + / −            throttle up / down (also PageUp / PageDown)
 *   Space            afterburner on / off — also drives the throttle to full
 *   Shift            momentary Direct law
 *   L                cycle control law: Assisted → Realistic → Direct
 *   , / .            pitch trim wheel · T resets it
 *   B                airbrake / wheel brakes
 *   X                pressure wave / air-pocket effect
 *   G / C / R / P    gear, camera, restart, pause
 *   Mouse free-look       click+hold LMB to steer; idle = nothing
 *   Two-finger scroll     orbit the camera horizontally / vertically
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

  /** Mouse-flight virtual stick, held between frames while the mode is on. */
  /**
   * True only while the primary button is held in mouse-flight mode.
   *
   * The pointer flies the aircraft *while held* and orbits the camera the rest
   * of the time. Without this, simply moving the trackpad to look around swung
   * the nose with it — which is exactly what "the plane changes direction on a
   * touchpad lookaround" was.
   */
  /** True only while a pointer button is held for a camera look-drag. */
  private looking = false;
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
      document.addEventListener("mousemove", this.onPointerMove);
      // On the whole document so a release outside the canvas still stops steering.
      document.addEventListener("pointerup", this.onPointerUp);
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
      document.removeEventListener("mousemove", this.onPointerMove);
      document.removeEventListener("pointerup", this.onPointerUp);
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

  /** Shaped state of one axis, for the development telemetry panel. */
  axis(name: "pitch" | "roll" | "yaw"): ShapedAxis {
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
      raw: { pitch: 0, roll: 0, yaw: 0 },
      filtered: { pitch: 0, roll: 0, yaw: 0 }
    };

    const keyboard = resolveKeyboardAttitude(this.keys);
    let rawPitch = keyboard.pitch + this.touchPitch;
    let rawRoll = keyboard.roll + this.touchRoll;
    let rawYaw = keyboard.yaw;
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
      throttleDemand += pad.throttle;
    }
    // A touch stick reports a continuous position too, so it gets the light
    // analogue filter rather than the heavy keyboard one.
    const touchDeflected = Math.abs(this.touchPitch) + Math.abs(this.touchRoll) > 0;
    const analog = Boolean(pad?.active) || touchDeflected;

    rawPitch = clamp(rawPitch);
    rawRoll = clamp(rawRoll);
    rawYaw = clamp(rawYaw);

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
      controls.pitch = pitch.command;
      controls.roll = roll.command;
      controls.yaw = yaw.command;
      controls.filtered = { pitch: pitch.filtered, roll: roll.filtered, yaw: yaw.filtered };
    } else {
      controls.pitch = rawPitch;
      controls.roll = rawRoll;
      controls.yaw = rawYaw;
      controls.filtered = { pitch: rawPitch, roll: rawRoll, yaw: rawYaw };
    }
    controls.raw = { pitch: rawPitch, roll: rawRoll, yaw: rawYaw };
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
    controls.brake = this.has("KeyB") || (pad?.brake ?? false);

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
    // after the hand stopped moving.
    controls.lookX = this.lookX;
    controls.lookY = this.lookY;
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

    return {
      pitch,
      roll,
      yaw,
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
    this.looking = false;
  };

  /**
   * Drag to look; nothing happens if you are not dragging.
   *
   * Free-look used to be *modeless*: one click captured the pointer and from
   * then on every scrap of mouse or trackpad movement orbited the camera. On a
   * laptop that means the view swings whenever a hand rests on the pad, and a
   * view swinging around a parked aeroplane is indistinguishable from the
   * aeroplane turning on the spot. Requiring a held button makes looking
   * something the player does on purpose, and matches every flight simulator
   * worth copying.
   *
   * Pointer lock is still requested, but only for the duration of a drag,
   * because it is the only way to get unbounded `movementX/Y` — without it the
   * cursor reaches the edge of the window and the pan stops dead.
   */
  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.surface) return;
    // Either button drags the view. Nothing here touches the flight controls.
    if (event.button !== 0 && event.button !== 2) return;
    this.looking = true;
    if (document.pointerLockElement === this.surface) return;
    // Rejects outright in an embedded frame that has not been granted the
    // feature. An unhandled rejection on every click is noise that buries real
    // errors, and free-look simply being unavailable is not a fault.
    void Promise.resolve(this.surface.requestPointerLock?.()).catch(() => undefined);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (this.looking && (event.button === 0 || event.button === 2)) {
      this.looking = false;
      // Drop any deltas gathered on the release frame so the view cannot
      // continue drifting after the hand has stopped.
      this.lookX = 0;
      this.lookY = 0;
      if (this.surface && document.pointerLockElement === this.surface) {
        document.exitPointerLock();
      }
    }
  };

  private readonly onContextMenu = (event: Event): void => {
    // Right-drag pans the view, so the context menu must not interrupt it.
    event.preventDefault();
  };

  private readonly onPointerLockChange = (): void => {
    this.locked = Boolean(this.surface) && document.pointerLockElement === this.surface;
    if (!this.locked) {
      this.lookX = 0;
      this.lookY = 0;
      this.looking = false;
    }
  };

  private readonly onPointerMove = (event: MouseEvent): void => {
    if (!this.locked) return;
    // Camera free-look, but only while a button is actually held down. Idle
    // pointer movement moves nothing at all.
    if (!this.looking) return;
    this.lookX += event.movementX;
    this.lookY += event.movementY;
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
