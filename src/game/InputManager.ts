export interface ControlState {
  /** -1 (nose down) .. 1 (nose up) */
  pitch: number;
  /** -1 (roll left) .. 1 (roll right) */
  roll: number;
  /** -1 .. 1 rudder — the flat "strafe" turn. */
  yaw: number;
  /** -1 .. 1 continuous throttle axis. */
  throttle: number;
  /** Wheel brakes / airbrake. */
  brake: boolean;
  /** Afterburner, held. */
  afterburner: boolean;
  /**
   * -1..1 persistent pitch trim. Biases the flight-path the autopilot holds, so
   * the aircraft will sit in a steady climb or descent hands-off.
   */
  pitchTrim: number;
  /** Held: relaxes the fly-by-wire envelope so stunts become possible. */
  directLaw: boolean;
  gearToggle: boolean;
  cameraToggle: boolean;
  pauseToggle: boolean;
  resetRequest: boolean;
}

type TouchAction =
  | "throttleUp"
  | "throttleDown"
  | "afterburner"
  | "direct"
  | "gear"
  | "camera"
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
  resetRequest: false
};

/**
 * Stick ramp rates, in units of "fraction of the remaining gap per second".
 * ~11 reaches full deflection in about a fifth of a second, which is quick
 * enough to feel direct and slow enough that a tap is a nudge, not a snap.
 */
const AXIS_DEFLECT_RATE = 11;
const AXIS_RETURN_RATE = 16;

/** Keys we swallow so the page never scrolls mid-flight. */
const SWALLOWED = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Space",
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyQ",
  "KeyE"
]);

/**
 * Control scheme
 * ──────────────
 *   W / S            throttle up / down
 *   A / D            rudder yaw — full flat left/right "strafe" turn
 *   ← / →            roll
 *   ↑ / ↓            pitch
 *   Q / E            pitch trim wheel (hold a climb or descent hands-off)
 *   T                reset trim
 *   Space            afterburner
 *   Shift            direct law (envelope override, for stunts)
 *   B                airbrake / wheel brakes
 *   G / C / R / P    gear, camera, restart, pause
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
   * Smoothed stick position, one entry per analogue axis.
   *
   * A key is binary: the raw axis snaps 0 → ±1 the instant it goes down. Fed
   * straight into the control law that is a step input, and no amount of
   * airframe tuning downstream can make a step feel smooth — it reads as a jerk
   * on every tap. These carry a spring-loaded stick between frames so the axis
   * ramps in and springs back instead.
   */
  private readonly axes: Record<"pitch" | "roll" | "yaw", number> = { pitch: 0, roll: 0, yaw: 0 };

  constructor() {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.clear);
    window.addEventListener("jla-touch-stick", this.onTouchStick as EventListener);
    window.addEventListener("jla-touch-action", this.onTouchAction as EventListener);
  }

  dispose(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.clear);
    window.removeEventListener("jla-touch-stick", this.onTouchStick as EventListener);
    window.removeEventListener("jla-touch-action", this.onTouchAction as EventListener);
  }

  /**
   * Read the controls for this frame.
   *
   * `dt` drives the stick ramp. It is optional so a caller that only wants the
   * button state (menus, tests) can omit it and get the raw axes.
   */
  sample(dt?: number): ControlState {
    const controls: ControlState = { ...empty };

    // Pitch and roll on the arrow keys — the stick.
    controls.pitch = (this.has("ArrowUp") ? 1 : 0) + (this.has("ArrowDown") ? -1 : 0) + this.touchPitch;
    controls.roll =
      (this.has("ArrowRight") ? 1 : 0) + (this.has("ArrowLeft") ? -1 : 0) + this.touchRoll;

    // A/D are the rudder: a flat, sliding left/right turn.
    controls.yaw = (this.has("KeyD") ? 1 : 0) + (this.has("KeyA") ? -1 : 0);

    // W/S drive a continuous throttle axis.
    controls.throttle =
      (this.has("KeyW") || this.touchButtons.has("throttleUp") ? 1 : 0) +
      (this.has("KeyS") || this.touchButtons.has("throttleDown") ? -1 : 0);

    // Q/E wind the trim wheel. This used to be a second roll axis, which did
    // exactly what the arrow keys already did.
    const trimRate = 0.9 / 60;
    if (this.has("KeyE")) this.pitchTrim += trimRate;
    if (this.has("KeyQ")) this.pitchTrim -= trimRate;
    if (this.consume("KeyT")) this.pitchTrim = 0;
    this.pitchTrim = clamp(this.pitchTrim);
    controls.pitchTrim = this.pitchTrim;

    controls.afterburner = this.has("Space") || this.touchButtons.has("afterburner");
    controls.directLaw =
      this.has("ShiftLeft") || this.has("ShiftRight") || this.touchButtons.has("direct");
    controls.brake = this.has("KeyB");

    controls.gearToggle = this.consume("KeyG") || this.consumeTouch("gear");
    controls.cameraToggle = this.consume("KeyC") || this.consumeTouch("camera");
    controls.pauseToggle =
      this.consume("KeyP") || this.consume("Escape") || this.consumeTouch("pause");
    controls.resetRequest = this.consume("KeyR");
    if (controls.resetRequest) this.pitchTrim = 0;

    this.applyGamepad(controls);

    controls.pitch = clamp(controls.pitch);
    controls.roll = clamp(controls.roll);
    controls.yaw = clamp(controls.yaw);
    controls.throttle = clamp(controls.throttle);

    if (dt !== undefined && dt > 0) {
      controls.pitch = this.ramp("pitch", controls.pitch, dt);
      controls.roll = this.ramp("roll", controls.roll, dt);
      controls.yaw = this.ramp("yaw", controls.yaw, dt);
    }
    return controls;
  }

  /**
   * Move one axis toward its raw demand at a bounded rate.
   *
   * Return-to-centre is deliberately quicker than deflection: a spring-loaded
   * stick snaps back faster than a pilot can push it, and a slow centre makes
   * the aircraft feel like it is still flying the last input after you let go.
   * The step is capped at one frame's worth so a long frame (a tile build, a
   * tab regaining focus) cannot teleport the stick to full deflection.
   */
  private ramp(axis: "pitch" | "roll" | "yaw", target: number, dt: number): number {
    const current = this.axes[axis];
    const returning = Math.abs(target) < Math.abs(current) && Math.sign(target) !== -Math.sign(current);
    const rate = returning ? AXIS_RETURN_RATE : AXIS_DEFLECT_RATE;
    const step = Math.min(rate * dt, 1);
    const next = current + (target - current) * step;
    // Kill the long exponential tail so a released stick reaches true zero.
    this.axes[axis] = Math.abs(next) < 0.002 && target === 0 ? 0 : clamp(next);
    return this.axes[axis];
  }

  private applyGamepad(controls: ControlState): void {
    const gamepad = navigator.getGamepads?.()[0];
    if (!gamepad) return;

    const deadzone = (value: number) => (Math.abs(value) > 0.14 ? value : 0);
    controls.roll += deadzone(gamepad.axes[0] ?? 0);
    controls.pitch += -deadzone(gamepad.axes[1] ?? 0);
    controls.yaw += deadzone(gamepad.axes[2] ?? 0);

    // Triggers as a throttle axis.
    controls.throttle += (gamepad.buttons[7]?.value ?? 0) - (gamepad.buttons[6]?.value ?? 0);

    controls.afterburner ||= gamepad.buttons[0]?.pressed ?? false;
    controls.directLaw ||= gamepad.buttons[2]?.pressed ?? false;
    controls.brake ||= gamepad.buttons[4]?.pressed ?? false;
    controls.gearToggle ||= this.consumeGamepad(gamepad, 1);
    controls.cameraToggle ||= this.consumeGamepad(gamepad, 3);
    controls.pauseToggle ||= this.consumeGamepad(gamepad, 9);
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
