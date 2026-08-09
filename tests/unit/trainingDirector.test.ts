import { describe, expect, it } from "vitest";
import {
  TRAINING_LESSONS,
  TrainingDirector,
  signedHeadingErrorDeg,
  type TrainingTelemetry
} from "../../src/game/TrainingDirector";

function telemetry(overrides: Partial<TrainingTelemetry> = {}): TrainingTelemetry {
  return {
    dt: 1 / 60,
    speed: 0,
    altitudeAGL: 0,
    verticalSpeed: 0,
    pitchDeg: 0,
    rollDeg: 0,
    headingDeg: 90,
    gForce: 1,
    alphaDeg: 2,
    stalled: false,
    landed: true,
    throttle: 0,
    gearDown: true,
    directLaw: false,
    takeoffSpeed: 160,
    runwayHeadingDeg: 90,
    ...overrides
  };
}

/** Run frames of identical telemetry until the phase settles or `limit` hits. */
function run(director: TrainingDirector, frames: number, t: TrainingTelemetry) {
  let last = null;
  for (let frame = 0; frame < frames; frame += 1) last = director.update(t);
  return last!;
}

describe("training director", () => {
  it("publishes a complete lesson catalogue", () => {
    const ids = TRAINING_LESSONS.map((lesson) => lesson.id);
    for (const required of [
      "takeoff",
      "landing",
      "basic-flight",
      "roll",
      "loop",
      "high-g-turn",
      "stall-recovery",
      "cobra"
    ]) {
      expect(ids).toContain(required);
    }
  });

  it("is inert until a lesson begins and after it stops", () => {
    const director = new TrainingDirector();
    expect(director.active).toBe(false);
    expect(director.update(telemetry())).toBeNull();
    director.begin("takeoff");
    expect(director.active).toBe(true);
    director.stop();
    expect(director.update(telemetry())).toBeNull();
  });

  it("briefs first, then hands a non-demo lesson straight to the player", () => {
    const director = new TrainingDirector();
    director.begin("takeoff");
    const briefing = director.update(telemetry())!;
    expect(briefing.phase).toBe("briefing");
    expect(briefing.input).toBeNull();

    // Briefing lasts a readable beat, then practice starts with no demo input.
    const after = run(director, 60 * 6, telemetry());
    expect(after.phase).toBe("practice");
    expect(after.input).toBeNull();
  });

  it("walks the takeoff lesson through rotation to gear-up", () => {
    const director = new TrainingDirector();
    director.begin("takeoff");
    run(director, 60 * 6, telemetry()); // through briefing

    // Step 1: throttle up.
    let status = run(director, 5, telemetry({ throttle: 1 }))!;
    expect(status.stepIndex).toBe(1);

    // Step 2: accelerate past half of rated takeoff speed.
    status = run(director, 5, telemetry({ throttle: 1, speed: 90 }));
    expect(status.stepIndex).toBe(2);

    // Step 3: airborne.
    status = run(director, 5, telemetry({ throttle: 1, speed: 120, landed: false }));
    expect(status.stepIndex).toBe(3);

    // Step 4: positive climb, held for its hold time.
    status = run(
      director,
      60 * 3,
      telemetry({
        throttle: 1,
        speed: 150,
        landed: false,
        verticalSpeed: 12,
        altitudeAGL: 300,
        pitchDeg: 12
      })
    );
    expect(status.stepIndex).toBe(4);

    // Step 5: gear up → debrief with a score.
    status = run(
      director,
      5,
      telemetry({
        throttle: 1,
        speed: 170,
        landed: false,
        verticalSpeed: 12,
        altitudeAGL: 400,
        gearDown: false
      })
    );
    expect(status.phase).toBe("debrief");
    expect(status.passed).toBe(true);
    expect(status.score).toBeGreaterThanOrEqual(40);
    expect(status.score).toBeLessThanOrEqual(100);
  });

  it("gives a corrective hint when the player is off profile", () => {
    const director = new TrainingDirector();
    director.begin("basic-flight");
    run(director, 60 * 6, telemetry({ landed: false, altitudeAGL: 800 }));
    const status = run(
      director,
      5,
      telemetry({ landed: false, altitudeAGL: 800, rollDeg: 35 })
    );
    expect(status.phase).toBe("practice");
    expect(status.hint.length).toBeGreaterThan(0);
  });

  it("costs score per correction started, not per frame off profile", () => {
    const clean = new TrainingDirector();
    const sloppy = new TrainingDirector();
    const climbGood = telemetry({
      throttle: 1, speed: 150, landed: false, verticalSpeed: 12, altitudeAGL: 300
    });
    const climbBad = telemetry({
      throttle: 1, speed: 150, landed: false, verticalSpeed: 0, altitudeAGL: 300
    });
    for (const director of [clean, sloppy]) {
      director.begin("takeoff");
      run(director, 60 * 6, telemetry());
      run(director, 5, telemetry({ throttle: 1 }));
      run(director, 5, telemetry({ throttle: 1, speed: 90 }));
      run(director, 5, telemetry({ throttle: 1, speed: 120, landed: false }));
    }
    // Both directors now sit on the climb-hold step. The sloppy run repeatedly
    // drops off profile before the hold completes — each lapse is one
    // correction — while the clean run holds it straight through.
    for (let wobble = 0; wobble < 5; wobble += 1) {
      run(sloppy, 10, climbGood);
      run(sloppy, 10, climbBad);
    }
    const finish = (director: TrainingDirector) => {
      run(director, 60 * 3, climbGood);
      return run(director, 5, telemetry({
        throttle: 1, speed: 170, landed: false, verticalSpeed: 12,
        altitudeAGL: 400, gearDown: false
      }));
    };
    const cleanResult = finish(clean);
    const sloppyResult = finish(sloppy);
    expect(cleanResult.phase).toBe("debrief");
    expect(sloppyResult.phase).toBe("debrief");
    expect(sloppyResult.score).toBeLessThan(cleanResult.score);
  });

  it("demonstrates aerobatic lessons with real flight inputs before practice", () => {
    const director = new TrainingDirector();
    director.begin("roll");
    run(director, 60 * 6, telemetry({ landed: false, altitudeAGL: 900, speed: 180 }));

    // The demo phase must produce actual stick commands, not transforms.
    const demo = director.update(
      telemetry({ landed: false, altitudeAGL: 900, speed: 180 })
    )!;
    expect(demo.phase).toBe("demo");
    expect(demo.input).not.toBeNull();
    expect(Math.abs(demo.input!.pitch)).toBeLessThanOrEqual(1);
    expect(Math.abs(demo.input!.roll)).toBeLessThanOrEqual(1);
  });

  it("always returns the aircraft to the player: the demo cannot run forever", () => {
    const director = new TrainingDirector();
    director.begin("loop");
    // Telemetry that never satisfies the demo's entry conditions.
    const stuck = telemetry({ landed: false, altitudeAGL: 100, speed: 60 });
    const status = run(director, 60 * 70, stuck);
    expect(status.phase).toBe("practice");
    expect(status.input).toBeNull();
  });

  it("tracks a full roll by accumulated roll travel, not an instantaneous angle", () => {
    const director = new TrainingDirector();
    director.begin("roll");
    run(director, 60 * 6, telemetry({ landed: false, altitudeAGL: 900, speed: 180 }));
    // Demo: give it conditions it accepts so it executes and recovers quickly.
    run(director, 60 * 60, telemetry({ landed: false, altitudeAGL: 900, speed: 180 }));

    // Practice step 1: settle level and fast.
    let status = run(director, 60 * 2, telemetry({ landed: false, altitudeAGL: 900, speed: 180 }));
    expect(status.phase).toBe("practice");
    expect(status.stepIndex).toBe(1);

    // Sweep the roll angle through a full revolution in 10° steps.
    for (let step = 0; step <= 36; step += 1) {
      const roll = ((step * 10 + 180) % 360) - 180;
      status = director.update(
        telemetry({ landed: false, altitudeAGL: 900, speed: 180, rollDeg: roll })
      )!;
    }
    expect(status.stepIndex).toBeGreaterThanOrEqual(2);
  });

  it("computes signed heading error across the wrap", () => {
    expect(signedHeadingErrorDeg(10, 350)).toBe(20);
    expect(signedHeadingErrorDeg(350, 10)).toBe(-20);
    expect(signedHeadingErrorDeg(90, 90)).toBe(0);
  });
});
