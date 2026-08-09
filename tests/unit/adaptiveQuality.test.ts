import { describe, expect, it } from "vitest";
import { AdaptiveQuality } from "../../src/game/AdaptiveQuality";

/** Run `seconds` of frames that each take `frameMs`. */
function run(governor: AdaptiveQuality, frameMs: number, seconds: number): number {
  const dt = frameMs / 1000;
  for (let t = 0; t < seconds; t += dt) governor.update(dt);
  return governor.renderScale;
}

describe("AdaptiveQuality", () => {
  it("leaves the scale alone when the frame budget is being met", () => {
    const governor = new AdaptiveQuality(1);
    expect(run(governor, 8.3, 10)).toBe(1);
  });

  it("sheds resolution when frames run long", () => {
    const governor = new AdaptiveQuality(1);
    const scale = run(governor, 33, 10); // a steady 30 fps
    expect(scale).toBeLessThan(0.8);
    expect(scale).toBeGreaterThanOrEqual(0.5);
  });

  it("never drops below the floor no matter how bad it gets", () => {
    const governor = new AdaptiveQuality(1);
    expect(run(governor, 200, 120)).toBe(0.5);
  });

  it("recovers resolution once the load lifts", () => {
    const governor = new AdaptiveQuality(1);
    const stressed = run(governor, 33, 10);
    const recovered = run(governor, 6, 30);
    expect(recovered).toBeGreaterThan(stressed);
    expect(recovered).toBeLessThanOrEqual(1);
  });

  /**
   * The failure mode worth guarding: a load that sits right on the boundary
   * makes a naive governor raise, miss, drop, and repeat forever. Hysteresis
   * plus the cooldown should settle it instead.
   */
  it("settles instead of pumping at the boundary", () => {
    const governor = new AdaptiveQuality(1);
    run(governor, 8.7, 6);
    const changes: number[] = [];
    let previous = governor.renderScale;
    for (let i = 0; i < 60 * 20; i += 1) {
      governor.update(8.7 / 1000);
      if (governor.renderScale !== previous) changes.push(governor.renderScale);
      previous = governor.renderScale;
    }
    expect(changes.length).toBeLessThanOrEqual(2);
  });

  it("ignores one-off stalls that resolution cannot fix", () => {
    const governor = new AdaptiveQuality(1);
    run(governor, 8.3, 3);
    governor.update(2.0); // a 2 s shader compile / tab switch
    run(governor, 8.3, 3);
    expect(governor.renderScale).toBe(1);
  });

  it("clamps to a lowered ceiling immediately", () => {
    const governor = new AdaptiveQuality(1);
    governor.setCeiling(0.75);
    expect(governor.renderScale).toBeLessThanOrEqual(0.75);
  });
});
