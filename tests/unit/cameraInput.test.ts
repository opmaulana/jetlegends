import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type { Aircraft } from "../../src/aircraft/Aircraft";
import {
  CameraController,
  CHASE_DISTANCE_SPANS,
  CHASE_HEIGHT_SPANS
} from "../../src/game/CameraController";
import {
  resolveKeyboardAttitude,
  resolveKeyboardThrottle,
  resolveWheelCameraInput,
  retainAfterburnerLatch
} from "../../src/game/InputManager";

describe("camera input", () => {
  it("gives every intention its own keys: arrows, Q/E and A/D are four different controls", () => {
    const none = { pitch: 0, roll: 0, yaw: 0, turn: 0 };

    // The stick: pure pitch and pure roll, and nothing else.
    expect(resolveKeyboardAttitude(new Set(["ArrowUp"]))).toEqual({ ...none, pitch: 1 });
    expect(resolveKeyboardAttitude(new Set(["ArrowDown"]))).toEqual({ ...none, pitch: -1 });
    expect(resolveKeyboardAttitude(new Set(["ArrowRight"]))).toEqual({ ...none, roll: 1 });
    expect(resolveKeyboardAttitude(new Set(["ArrowLeft"]))).toEqual({ ...none, roll: -1 });

    // The pedals. Q is left rudder, E is right rudder, and neither produces a
    // bank, a pitch demand or a heading — that is what "pure rudder" means.
    expect(resolveKeyboardAttitude(new Set(["KeyQ"]))).toEqual({ ...none, yaw: -1 });
    expect(resolveKeyboardAttitude(new Set(["KeyE"]))).toEqual({ ...none, yaw: 1 });

    // Fighter steering. A/D are no longer rudder aliases: they state an
    // outcome, which `TurnDirector` turns into a bank and a load factor.
    expect(resolveKeyboardAttitude(new Set(["KeyA"]))).toEqual({ ...none, turn: -1 });
    expect(resolveKeyboardAttitude(new Set(["KeyD"]))).toEqual({ ...none, turn: 1 });
    expect(resolveKeyboardAttitude(new Set(["KeyD"])).yaw).toBe(0);
    expect(resolveKeyboardAttitude(new Set(["KeyA"])).yaw).toBe(0);
    expect(resolveKeyboardAttitude(new Set(["KeyE"])).turn).toBe(0);

    // No key drives two demands, and no demand has two unrelated owners.
    expect(resolveKeyboardAttitude(new Set(["KeyA"])).roll).toBe(0);
    expect(resolveKeyboardAttitude(new Set(["ArrowLeft"])).yaw).toBe(0);
    expect(resolveKeyboardAttitude(new Set(["ArrowLeft"])).turn).toBe(0);
  });

  it("lets every lateral control coexist rather than making them exclusive", () => {
    // `Shift + → + ↑ + E` is roll, pull and right rudder at once; adding D puts
    // a steering demand on top of all three. Nothing here is a mode.
    const all = resolveKeyboardAttitude(
      new Set(["ArrowRight", "ArrowUp", "KeyE", "KeyD"])
    );
    expect(all).toEqual({ pitch: 1, roll: 1, yaw: 1, turn: 1 });

    // Opposing keys cancel within their own demand and leave the others alone.
    const opposed = resolveKeyboardAttitude(new Set(["KeyQ", "KeyE", "KeyD"]));
    expect(opposed.yaw).toBe(0);
    expect(opposed.turn).toBe(1);
  });

  it("keeps W/S on the throttle and off the pitch axis", () => {
    // W/S must never command pitch, or a player holding W for thrust gets a
    // pitch input they never asked for.
    expect(resolveKeyboardAttitude(new Set(["KeyW"])).pitch).toBe(0);
    expect(resolveKeyboardAttitude(new Set(["KeyS"])).pitch).toBe(0);
    expect(resolveKeyboardThrottle(new Set(["KeyW"]))).toBe(1);
    expect(resolveKeyboardThrottle(new Set(["KeyS"]))).toBe(-1);
  });

  it("does not change what a held key does at the moment of liftoff", () => {
    // The regression this locks down: W used to be throttle on the ground and
    // pitch in the air, switched on a weight-on-wheels flag. The instant the
    // wheels left the runway the key the player was holding for thrust became
    // full nose-up, and the aircraft departed into an uncommanded climb —
    // 37 000 ft at +46 000 ft/min, with the HUD legend still reading
    // "W/S Throttle" throughout.
    //
    // The mapping now takes no ground argument at all, so there is no longer
    // a moment at which it can change. This asserts the resulting behaviour:
    // holding W is thrust and nothing else, whatever the aircraft is doing.
    const held = new Set(["KeyW"]);
    expect(resolveKeyboardAttitude(held).pitch).toBe(0);
    expect(resolveKeyboardThrottle(held)).toBe(1);
    expect(resolveKeyboardAttitude.length).toBe(1);
    expect(resolveKeyboardThrottle.length).toBe(1);
  });

  it("mirrors the whole stick onto the arrow keys", () => {
    expect(resolveKeyboardAttitude(new Set(["ArrowRight"])).roll).toBe(1);
    expect(resolveKeyboardAttitude(new Set(["ArrowLeft"])).roll).toBe(-1);
    // Reaching for the up arrow has to raise the nose, not spool the engine.
    expect(resolveKeyboardAttitude(new Set(["ArrowUp"])).pitch).toBe(1);
    expect(resolveKeyboardAttitude(new Set(["ArrowDown"])).pitch).toBe(-1);
  });

  it("puts the throttle lever somewhere the stick is not", () => {
    expect(resolveKeyboardThrottle(new Set(["Equal"]))).toBe(1);
    expect(resolveKeyboardThrottle(new Set(["Minus"]))).toBe(-1);
    expect(resolveKeyboardThrottle(new Set(["PageUp"]))).toBe(1);
    expect(resolveKeyboardThrottle(new Set(["PageDown"]))).toBe(-1);
    expect(resolveKeyboardThrottle(new Set(["ArrowUp"]))).toBe(0);
  });
  it("never orbits the view from a scroll — every gesture is a zoom", () => {
    // Two-finger pan used to orbit the camera. On a trackpad that meant the
    // view swung around the aeroplane whenever a hand brushed the pad, which
    // reads as the aircraft rotating on the spot rather than the camera
    // moving. Orbiting is a deliberate drag now; a scroll only changes range.
    const gestures: Array<[number, number, number, boolean]> = [
      [34, -18, 0, false],   // trackpad two-finger pan
      [0, 16, 0, false],     // trackpad vertical
      [0, -12, 0, true],     // pinch
      [0, 3, 1, false],      // stepped wheel, line mode
      [0, 100, 0, false]     // stepped wheel, large pixel delta
    ];
    for (const [deltaX, deltaY, deltaMode, pinch] of gestures) {
      const gesture = resolveWheelCameraInput(deltaX, deltaY, deltaMode, pinch);
      expect(gesture.lookX).toBe(0);
      expect(gesture.lookY).toBe(0);
      expect(gesture.zoom).toBe(deltaY);
    }
  });

  it("snaps the default chase camera close behind the aircraft", () => {
    const camera = new THREE.PerspectiveCamera(68, 16 / 9, 0.3, 10_000);
    const controller = new CameraController(camera);
    const aircraft = {
      visualSpan: 20,
      position: new THREE.Vector3(10, 3, 40),
      forwardVector: new THREE.Vector3(0, 0, 1)
    } as unknown as Aircraft;

    controller.snapTo(aircraft);

    expect(camera.position.z).toBeCloseTo(40 - 20 * CHASE_DISTANCE_SPANS);
    expect(camera.position.y).toBeCloseTo(3 + 20 * CHASE_HEIGHT_SPANS);
    // Derived from the constants rather than hard-coded, so a deliberate change
    // to the standoff does not read as a broken test — while still holding the
    // property that matters: close behind the tail, not several wingspans away.
    const expected = Math.hypot(20 * CHASE_DISTANCE_SPANS, 20 * CHASE_HEIGHT_SPANS);
    expect(camera.position.distanceTo(aircraft.position)).toBeCloseTo(expected, 3);
    expect(camera.position.distanceTo(aircraft.position)).toBeLessThan(20 * 2);
  });

  it("suppresses random buffet displacement during a stabilized Zen ride", () => {
    const camera = new THREE.PerspectiveCamera(68, 16 / 9, 0.3, 10_000);
    const controller = new CameraController(camera);
    const aircraft = {
      visualSpan: 20,
      position: new THREE.Vector3(0, 3000, 0),
      forwardVector: new THREE.Vector3(0, 0, 1),
      rightVector: new THREE.Vector3(1, 0, 0),
      upVector: new THREE.Vector3(0, 1, 0),
      orientation: new THREE.Quaternion()
    } as unknown as Aircraft;
    controller.snapTo(aircraft);
    controller.addShake(1);
    const random = vi.spyOn(Math, "random");
    controller.update(aircraft, 1 / 60, 0, true);
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it("keeps the aircraft screen-centred while touchpad look orbits the camera", () => {
    const camera = new THREE.PerspectiveCamera(68, 16 / 9, 0.3, 10_000);
    const controller = new CameraController(camera);
    const aircraft = {
      visualSpan: 20,
      position: new THREE.Vector3(20, 3000, 70),
      forwardVector: new THREE.Vector3(0, 0, 1),
      rightVector: new THREE.Vector3(1, 0, 0),
      upVector: new THREE.Vector3(0, 1, 0),
      orientation: new THREE.Quaternion()
    } as unknown as Aircraft;
    controller.snapTo(aircraft);
    controller.look(180, -90);
    controller.update(aircraft, 1 / 60, 0, false);
    camera.updateMatrixWorld();

    const onScreen = aircraft.position.clone().project(camera);
    expect(onScreen.x).toBeCloseTo(0, 5);
    expect(onScreen.y).toBeCloseTo(0, 5);
  });
});

/**
 * The mouse moves the camera. It does not fly the aeroplane.
 *
 * There used to be a mouse-flight mode in which holding the left button turned
 * the pointer into a virtual stick. The problem was never that it flew badly —
 * it was that the *same gesture* both looked around and steered, so dragging to
 * see where you were going silently rolled and pitched the aircraft, and there
 * was no way to tell which was happening. These pin the guarantee that no
 * pointer gesture can reach a control surface by any route.
 */
describe("the pointer never reaches the flight controls", () => {
  it("keeps every wheel gesture on the camera", () => {
    for (const [dx, dy, mode, pinch] of [
      [0, 120, 0, false],
      [40, -30, 0, false],
      [0, 3, 1, false],
      [0, -2, 0, true]
    ] as Array<[number, number, number, boolean]>) {
      const gesture = resolveWheelCameraInput(dx, dy, mode, pinch);
      // A scroll changes how far away the shot sits, and nothing else — no
      // orbit, and above all no control demand.
      expect(gesture.lookX).toBe(0);
      expect(gesture.lookY).toBe(0);
      expect(gesture.zoom).toBe(dy);
    }
  });

  it("derives attitude from the keyboard alone", () => {
    // With no keys held there is no demand, whatever the pointer is doing:
    // the attitude resolver has no pointer input to be influenced by, which is
    // the structural version of the guarantee.
    expect(resolveKeyboardAttitude(new Set())).toEqual({ pitch: 0, roll: 0, yaw: 0, turn: 0 });
    expect(resolveKeyboardThrottle(new Set())).toBe(0);
  });
});

describe("the throttle key always works", () => {
  /**
   * The bug this pins: reheat latches on a key press and adds a standing +1 to
   * the throttle demand, while S contributes −1. They cancelled exactly, so a
   * single press of Space at any point in a flight made S silently stop working
   * for the rest of it — with nothing on the HUD to say why.
   */
  it("drops a latched burner the moment the throttle is commanded closed", () => {
    // S held: the lever is coming back, so the burner comes out of the detent.
    expect(retainAfterburnerLatch(true, resolveKeyboardThrottle(new Set(["KeyS"])))).toBe(false);
    expect(retainAfterburnerLatch(true, resolveKeyboardThrottle(new Set(["Minus"])))).toBe(false);
    expect(retainAfterburnerLatch(true, resolveKeyboardThrottle(new Set(["PageDown"])))).toBe(false);
  });

  it("leaves it alone while the throttle is opening or steady", () => {
    expect(retainAfterburnerLatch(true, resolveKeyboardThrottle(new Set()))).toBe(true);
    expect(retainAfterburnerLatch(true, resolveKeyboardThrottle(new Set(["KeyW"])))).toBe(true);
  });

  it("holding both keys is not a throttle-down command", () => {
    // W and S together cancel to zero, which is "no demand" rather than
    // "closing" — the burner should survive it.
    expect(retainAfterburnerLatch(true, resolveKeyboardThrottle(new Set(["KeyW", "KeyS"])))).toBe(true);
  });

  it("never lights the burner on its own", () => {
    expect(retainAfterburnerLatch(false, resolveKeyboardThrottle(new Set(["KeyW"])))).toBe(false);
  });
});
