import { describe, expect, it } from "vitest";
import {
  PointerLookRouter,
  UI_POINTER_ATTRIBUTE,
  pointerBelongsToWorld
} from "../../src/game/InputManager";
import {
  DEFAULT_STICK_SHAPE,
  shapeVirtualStick
} from "../../src/aircraft/VirtualStick";

/**
 * Who owns a press, and what that ownership guarantees.
 *
 * The desktop version of this bug — one drag that both looked around and flew
 * the aeroplane — was fixed by removing mouse flight outright. The same class of
 * defect returns on a touchscreen unless ownership is explicit, because there
 * the stick and the camera are driven by fingers on the same glass. These tests
 * pin the rule down: whichever region a press *starts* in owns it until it
 * lifts, and everything else receives nothing at all.
 */

/**
 * The smallest thing that behaves like an element for ownership purposes.
 *
 * `pointerBelongsToWorld` is duck-typed precisely so this is possible — the rule
 * is a decision about ancestry, not something that needs a browser to evaluate.
 */
function element(options: { ui?: boolean; parent?: FakeElement } = {}): FakeElement {
  const node: FakeElement = {
    ui: options.ui ?? false,
    parent: options.parent ?? null,
    closest(selector: string) {
      if (selector !== `[${UI_POINTER_ATTRIBUTE}]`) return null;
      let current: FakeElement | null = node;
      while (current) {
        if (current.ui) return current;
        current = current.parent;
      }
      return null;
    },
    contains(other: unknown) {
      let current = other as FakeElement | null;
      while (current) {
        if (current === node) return true;
        current = current.parent;
      }
      return false;
    }
  };
  return node;
}

interface FakeElement {
  ui: boolean;
  parent: FakeElement | null;
  closest(selector: string): unknown;
  contains(other: unknown): boolean;
}

describe("pointer ownership", () => {
  it("gives a press that lands on the world to the camera", () => {
    const surface = element();
    const sky = element({ parent: surface });

    expect(pointerBelongsToWorld(surface, surface)).toBe(true);
    expect(pointerBelongsToWorld(sky, surface)).toBe(true);
  });

  it("gives a press that lands on an overlay to the overlay", () => {
    const surface = element();
    const panel = element({ ui: true, parent: surface });
    const slider = element({ parent: panel });
    const knob = element({ parent: slider });

    // Marked subtrees own their pointers, and ownership is inherited — so
    // individual knobs, labels and handles do not each have to opt in, which is
    // exactly the sort of thing that gets forgotten and reopens the bug.
    expect(pointerBelongsToWorld(panel, surface)).toBe(false);
    expect(pointerBelongsToWorld(slider, surface)).toBe(false);
    expect(pointerBelongsToWorld(knob, surface)).toBe(false);
  });

  it("refuses anything that is not the world at all", () => {
    const surface = element();
    expect(pointerBelongsToWorld(element(), surface)).toBe(false);
    expect(pointerBelongsToWorld(null, surface)).toBe(false);
    expect(pointerBelongsToWorld(undefined, surface)).toBe(false);
    expect(pointerBelongsToWorld({}, surface)).toBe(false);
    expect(pointerBelongsToWorld(surface, null)).toBe(false);
  });
});

describe("multitouch look routing", () => {
  const drained = { x: 0, y: 0 };

  it("moves the view by exactly what an owned press travelled", () => {
    const router = new PointerLookRouter();
    router.claim(1, 100, 100, true);
    router.move(1, 160, 130);

    expect(router.drain(drained)).toEqual({ x: 60, y: 30 });
    // Deltas, not levels: a second drain with no movement is zero, or the view
    // would keep panning forever after the hand stopped.
    expect(router.drain(drained)).toEqual({ x: 0, y: 0 });
  });

  it("ignores a press it does not own, however far it travels", () => {
    const router = new PointerLookRouter();
    // Nothing claimed: this is the finger on the stick, or on a slider.
    router.move(7, 0, 0);
    router.move(7, 900, 700);

    expect(router.drain(drained)).toEqual({ x: 0, y: 0 });
    expect(router.looking).toBe(false);
  });

  it("lets one finger fly while another looks, without either contaminating the other", () => {
    // The mobile equivalent of the desktop mouse bug. Finger 1 is on the stick
    // and was never offered to the camera; finger 2 is on open sky.
    const router = new PointerLookRouter();
    router.claim(2, 500, 200, true);

    // Both fingers move a long way, on the same frames.
    router.move(1, 120, 560);
    router.move(2, 540, 220);
    router.move(1, 40, 620);
    router.move(2, 560, 260);

    // Only finger 2's travel reached the camera, and all of it did.
    expect(router.drain(drained)).toEqual({ x: 60, y: 60 });
    expect(router.ownedCount).toBe(1);
  });

  it("keeps looking while any finger remains, and stops when the last one lifts", () => {
    const router = new PointerLookRouter();
    router.claim(1, 0, 0, true);
    router.claim(2, 0, 0, true);

    expect(router.release(1)).toBe(false);
    expect(router.looking).toBe(true);
    expect(router.release(2)).toBe(true);
    expect(router.looking).toBe(false);
  });

  it("drops travel gathered on the release frame", () => {
    const router = new PointerLookRouter();
    router.claim(1, 0, 0, true);
    router.move(1, 300, 300);
    router.release(1);

    // The hand has stopped, so the view must stop with it rather than coasting.
    expect(router.drain(drained)).toEqual({ x: 0, y: 0 });
  });

  it("survives a lock that a touchscreen was never going to grant", () => {
    // Pointer lock does not exist on a phone. Dropping touch pointers when it
    // fails would leave mobile unable to look around at all.
    const router = new PointerLookRouter();
    router.claim(1, 0, 0, true);
    router.claim(2, 0, 0, false);

    router.dropUnmeasured();

    expect(router.owns(1)).toBe(true);
    expect(router.owns(2)).toBe(false);
  });

  it("forgets everything on focus loss", () => {
    const router = new PointerLookRouter();
    router.claim(1, 0, 0, true);
    router.move(1, 200, 200);
    router.clear();

    expect(router.looking).toBe(false);
    expect(router.drain(drained)).toEqual({ x: 0, y: 0 });
    // And a stale pointer that reappears is not honoured.
    router.move(1, 900, 900);
    expect(router.drain(drained)).toEqual({ x: 0, y: 0 });
  });
});

describe("the touch stick is a real analogue stick", () => {
  it("preserves the direction the thumb actually pointed", () => {
    // Eight-way quantisation is the failure this rules out: a thumb at 37° must
    // produce a command at 37°, not snapped to 45°.
    for (const degrees of [7, 23, 37, 62, 118, 199, 271, 344]) {
      const radians = (degrees * Math.PI) / 180;
      const reading = shapeVirtualStick(
        Math.cos(radians) * 0.8,
        Math.sin(radians) * 0.8
      );
      expect(reading.angle).toBeCloseTo(
        Math.atan2(Math.sin(radians), Math.cos(radians)),
        6
      );
      expect(reading.active).toBe(true);
    }
  });

  it("reaches equal authority in every direction, not more on the diagonals", () => {
    // A per-axis clamp lets the corners of the square through and makes a full
    // diagonal √2 times as strong as a full cardinal push — the aircraft
    // measurably more capable on the diagonals, for no discoverable reason.
    for (let degrees = 0; degrees < 360; degrees += 15) {
      const radians = (degrees * Math.PI) / 180;
      const reading = shapeVirtualStick(Math.cos(radians) * 3, Math.sin(radians) * 3);
      expect(reading.magnitude).toBeCloseTo(1, 6);
    }
  });

  it("holds a centred thumb at exactly zero, radially", () => {
    // Radial, so there is no plus-shaped hole: a diagonal nudge inside the
    // deadzone is silent on both axes rather than on one of them.
    const inside = DEFAULT_STICK_SHAPE.deadzone * 0.7;
    const diagonal = shapeVirtualStick(inside * Math.SQRT1_2, inside * Math.SQRT1_2);
    expect(diagonal.x).toBe(0);
    expect(diagonal.y).toBe(0);
    expect(diagonal.active).toBe(false);

    expect(shapeVirtualStick(0, 0).active).toBe(false);
  });

  it("rises smoothly from the edge of the deadzone rather than jumping", () => {
    const justOutside = shapeVirtualStick(DEFAULT_STICK_SHAPE.deadzone + 0.005, 0);
    expect(justOutside.active).toBe(true);
    expect(Math.abs(justOutside.x)).toBeLessThan(0.05);

    // And is monotonic all the way to the stop — two thumb positions must never
    // produce the same command, which reads to the pilot as the stick sticking.
    let previous = -1;
    for (let r = DEFAULT_STICK_SHAPE.deadzone + 0.01; r <= 1; r += 0.02) {
      const reading = shapeVirtualStick(r, 0);
      expect(reading.x).toBeGreaterThan(previous);
      previous = reading.x;
    }
  });

  it("keeps mixed roll and pitch demands independently reachable", () => {
    // "37 % roll and 62 % pull" has to be something the stick can say.
    const reading = shapeVirtualStick(0.37, -0.62);
    expect(reading.x).toBeGreaterThan(0);
    expect(reading.y).toBeLessThan(0);
    expect(Math.abs(reading.y)).toBeGreaterThan(Math.abs(reading.x));
  });

  it("does not depend on how often it is sampled", () => {
    // Stateless and dt-free, so the same thumb position is the same command at
    // any frame rate. All the smoothing lives downstream in `ControlShaper`,
    // where every device already shares it.
    const first = shapeVirtualStick(0.5, -0.3);
    const snapshot = { x: first.x, y: first.y };
    for (let i = 0; i < 500; i += 1) shapeVirtualStick(0.5, -0.3);
    const again = shapeVirtualStick(0.5, -0.3);
    expect(again.x).toBe(snapshot.x);
    expect(again.y).toBe(snapshot.y);
  });
});
