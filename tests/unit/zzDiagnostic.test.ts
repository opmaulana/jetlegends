import { describe, it } from "vitest";
import { StabilityRig, spread } from "./helpers/cameraStability";
import { cruising } from "./helpers/flight";
import type { StabilityReport } from "../../src/game/CameraStabilityMonitor";

/** TEMPORARY diagnostic harness — prints measurements, asserts nothing. */

function px(n: number): string {
  return n.toFixed(3).padStart(9);
}

interface Chan {
  oneSecond: { rms: number; peak: number; p95: number };
  reversalsPerSecond: number;
}

function line(label: string, r: Chan): string {
  return (
    `  ${label.padEnd(24)} rms ${px(r.oneSecond.rms)}  p95 ${px(r.oneSecond.p95)}` +
    `  peak ${px(r.oneSecond.peak)}  rev/s ${r.reversalsPerSecond.toFixed(1).padStart(6)}`
  );
}

function dump(title: string, report: StabilityReport): void {
  console.log(`\n── ${title} ── state=${report.state}`);
  console.log(line("FPM px (raw)", report.fpm));
  console.log(line("FPM px (displayed)", report.displayedFpm));
  console.log(line("aircraft centroid px", report.aircraft));
  console.log(line("boresight px", report.boresight));
  console.log(line("camera ang deg/s", report.angular));
  console.log(line("camera angAcc deg/s2", report.angularAcceleration));
  console.log(line("camera rel pos m", report.relativePosition));
  console.log(line("fov deg", report.fov));
  console.log(line("velocity dir deg/s", report.velocityDirection));
  console.log(line("airframe rate deg/s", report.orientation));
}

const JITTER = 0.35;

describe("diagnostic", () => {
  it("frozen aircraft, jittered frame time", () => {
    const rig = new StabilityRig(cruising(3000, 240), { frozen: true, dtJitter: JITTER });
    rig.converge(5);
    rig.run(20);
    dump("FROZEN AIRCRAFT, jittered dt (20 s)", rig.report);
    const s = rig.samples;
    console.log(
      "  camera pos spread m:",
      spread(s.map((x) => x.cameraPosition.x)).toExponential(2),
      spread(s.map((x) => x.cameraPosition.y)).toExponential(2),
      spread(s.map((x) => x.cameraPosition.z)).toExponential(2)
    );
  });

  it("steady cruise, jittered frame time", () => {
    const rig = new StabilityRig(cruising(3000, 240), { dtJitter: JITTER });
    rig.converge(5, { throttle: 0.65 });
    rig.run(20, { throttle: 0.65 });
    dump("STEADY CRUISE, jittered dt (20 s)", rig.report);
  });

  it("steady cruise, regular frame time", () => {
    const rig = new StabilityRig(cruising(3000, 240), { dtJitter: 0 });
    rig.converge(5, { throttle: 0.65 });
    rig.run(20, { throttle: 0.65 });
    dump("STEADY CRUISE, regular dt (20 s)", rig.report);
  });

  it("steady cruise, jittered frame time, OLD throttled HUD publish", () => {
    const rig = new StabilityRig(cruising(3000, 240), {
      dtJitter: JITTER,
      throttledHud: true
    });
    rig.converge(5, { throttle: 0.65 });
    rig.run(20, { throttle: 0.65 });
    dump("STEADY CRUISE, jittered dt, 12.5 Hz marker publish (20 s)", rig.report);
  });

  it("steady 30 degree turn", () => {
    const rig = new StabilityRig(cruising(3000, 240), { dtJitter: JITTER });
    rig.converge(6, { throttle: 0.8, roll: 0.18 });
    rig.run(15, { throttle: 0.8, roll: 0.18, pitch: 0.12 });
    dump("STEADY 30° TURN, jittered dt (15 s)", rig.report);
  });

  it("turn, jittered frame time", () => {
    const rig = new StabilityRig(cruising(3000, 240), { dtJitter: JITTER });
    rig.converge(5, { throttle: 0.8 });
    rig.run(15, { throttle: 0.8, roll: 0.45, pitch: 0.25 });
    dump("TURN, jittered dt (15 s)", rig.report);
  });

  it("loop, jittered frame time", () => {
    const rig = new StabilityRig(cruising(3000, 320), { dtJitter: JITTER });
    rig.converge(5, { throttle: 1 });
    rig.run(12, { throttle: 1, pitch: 0.8 });
    dump("LOOP, jittered dt (12 s)", rig.report);
  });

  it("low level, ground clamp in range", () => {
    const state = cruising(60, 220);
    const rig = new StabilityRig(state, { dtJitter: JITTER, groundElevation: 0 });
    rig.converge(5, { throttle: 0.8 });
    rig.run(15, { throttle: 0.8 });
    dump("LOW LEVEL 60 m (15 s)", rig.report);
  });

  it("high alpha", () => {
    const rig = new StabilityRig(cruising(4000, 150), { dtJitter: JITTER });
    rig.converge(4, { throttle: 0.4 });
    rig.run(12, { throttle: 0.4, pitch: 1, directLaw: true });
    dump("HIGH ALPHA / DIRECT (12 s)", rig.report);
  });

  it("free look then release", () => {
    const rig = new StabilityRig(cruising(3000, 240), { dtJitter: JITTER });
    rig.converge(5, { throttle: 0.65 });
    for (let i = 0; i < 120; i += 1) rig.step({ throttle: 0.65 }, { dx: 6, dy: 2 });
    const during = rig.report;
    console.log(`\n── FREE LOOK (dragging) ── state=${during.state}` +
      ` share=${during.playerLookShare.toFixed(2)}`);
    console.log(line("FPM px (raw)", during.fpm));
    rig.monitor.reset();
    rig.run(10, { throttle: 0.65 });
    dump("AFTER RELEASE (10 s)", rig.report);
  });

  it("frame rates", () => {
    console.log("");
    for (const fps of [30, 60, 120, 240]) {
      const rig = new StabilityRig(cruising(3000, 240), { fps, dtJitter: JITTER });
      rig.converge(5, { throttle: 0.65 });
      rig.run(10, { throttle: 0.65 });
      const r = rig.report;
      console.log(
        `  ${String(fps).padStart(3)} fps  raw ${r.fpm.oneSecond.rms.toFixed(3)}` +
          `  displayed ${r.displayedFpm.oneSecond.rms.toFixed(3)} px` +
          ` (peak ${r.displayedFpm.oneSecond.peak.toFixed(3)},` +
          ` ${r.displayedFpm.reversalsPerSecond.toFixed(0)} rev/s)` +
          `  aircraft ${r.aircraft.oneSecond.rms.toFixed(3)} px  ${r.state}`
      );
    }
  });
});
