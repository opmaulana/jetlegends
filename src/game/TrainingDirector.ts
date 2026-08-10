import * as THREE from "three";
import type { FlightInput } from "../aircraft/FlightDynamics";

/**
 * Flight-school director: guided lessons with real-physics demonstrations.
 *
 * The director never writes aircraft state. In its demonstration phase it
 * produces the same `FlightInput` a human produces, through the same
 * fly-by-wire — exactly the Zen autopilot's contract. In practice phases it
 * only *observes* telemetry, walks the player through steps, and grades the
 * result. Ownership stays clean: player or director commands into flight
 * control, physics owns the pose.
 */

export type TrainingLessonId =
  | "takeoff"
  | "basic-flight"
  | "roll"
  | "loop"
  | "high-g-turn"
  | "stall-recovery"
  | "cobra"
  | "landing";

export type TrainingPhase = "briefing" | "demo" | "practice" | "debrief";

export interface TrainingLessonInfo {
  id: TrainingLessonId;
  name: string;
  summary: string;
  /** Human-readable entry conditions shown in the briefing. */
  entry: string;
  /** Whether the director can demonstrate the maneuver first. */
  demo: boolean;
}

export const TRAINING_LESSONS: TrainingLessonInfo[] = [
  {
    id: "takeoff",
    name: "Takeoff",
    summary: "Full-throttle roll, rotation and a clean initial climb.",
    entry: "Start on the runway (press R to reset to the threshold).",
    demo: false
  },
  {
    id: "basic-flight",
    name: "Basic flight",
    summary: "Straight-and-level, gentle banked turns, returning to level.",
    entry: "Airborne, above 300 m.",
    demo: false
  },
  {
    id: "roll",
    name: "Aileron roll",
    summary: "A full 360° roll about the flight path.",
    entry: "Above 140 m/s and 600 m — the demo sets this up for you.",
    demo: true
  },
  {
    id: "loop",
    name: "Loop",
    summary: "A complete vertical circle, wings level throughout.",
    entry: "Above 200 m/s and 1 000 m with full power.",
    demo: true
  },
  {
    id: "high-g-turn",
    name: "High-G turn",
    summary: "A sustained hard turn above 4 G through 180° of heading.",
    entry: "Above 180 m/s with energy to spare.",
    demo: false
  },
  {
    id: "stall-recovery",
    name: "Stall & recovery",
    summary: "Slow to the stall deliberately, then recover with height in hand.",
    entry: "Above 1 200 m so the recovery has room.",
    demo: false
  },
  {
    id: "cobra",
    name: "Cobra",
    summary: "Dynamic deceleration: full aft stick, past 50° alpha, unload, recover.",
    entry: "120–250 m/s in Direct law (hold Shift).",
    demo: true
  },
  {
    id: "landing",
    name: "Landing",
    summary: "Configure, align, fly the glidepath, flare and stop.",
    entry: "Inbound to your destination runway with gear available.",
    demo: false
  }
];

export interface TrainingTelemetry {
  dt: number;
  /** m/s airspeed. */
  speed: number;
  altitudeAGL: number;
  verticalSpeed: number;
  pitchDeg: number;
  rollDeg: number;
  headingDeg: number;
  gForce: number;
  alphaDeg: number;
  stalled: boolean;
  landed: boolean;
  /** 0..1 engine lever state. */
  throttle: number;
  gearDown: boolean;
  directLaw: boolean;
  /** The aircraft's rated takeoff speed, m/s. */
  takeoffSpeed: number;
  runwayHeadingDeg?: number;
  /** ILS-style deviations when a destination runway is active. */
  localizerDev?: number;
  glideslopeDev?: number;
}

export interface TrainingUpdate {
  lesson: TrainingLessonId;
  phase: TrainingPhase;
  stepIndex: number;
  stepCount: number;
  instruction: string;
  hint: string;
  /** 0..1 across the whole lesson. */
  progress: number;
  /** Null until the debrief. */
  passed: boolean | null;
  score: number;
  /** Non-null only while the director is flying the demonstration. */
  input: FlightInput | null;
}

export function signedHeadingErrorDeg(targetDeg: number, currentDeg: number): number {
  return ((targetDeg - currentDeg + 540) % 360) - 180;
}

/** Scratch state a step may accumulate across frames. */
interface StepScratch {
  rollAccum: number;
  headingAccum: number;
  previousRoll: number;
  previousHeading: number;
  apexSeen: boolean;
  timer: number;
}

interface LessonStep {
  text: string;
  /** True while the objective is currently satisfied. */
  check(t: TrainingTelemetry, s: StepScratch): boolean;
  /** Seconds `check` must hold continuously. Default: instant. */
  hold?: number;
  /** Live correction shown while the objective is not satisfied. */
  hint?(t: TrainingTelemetry, s: StepScratch): string;
}

function neutralInput(): FlightInput {
  return {
    pitch: 0,
    roll: 0,
    yaw: 0,
    throttle: 0,
    pitchTrim: 0,
    brake: false,
    afterburner: false,
    directLaw: false
  };
}

function throttleAxis(current: number, target: number): number {
  const error = target - current;
  return Math.abs(error) < 0.025 ? 0 : THREE.MathUtils.clamp(error * 3.2, -1, 1);
}

function freshScratch(): StepScratch {
  return {
    rollAccum: 0,
    headingAccum: 0,
    previousRoll: Number.NaN,
    previousHeading: Number.NaN,
    apexSeen: false,
    timer: 0
  };
}

/** Unwrap a −180..180 angular delta. */
function angularDelta(current: number, previous: number): number {
  if (!Number.isFinite(previous)) return 0;
  return ((current - previous + 540) % 360) - 180;
}

function levelHint(t: TrainingTelemetry): string {
  if (t.rollDeg > 10) return "Roll left — wings level.";
  if (t.rollDeg < -10) return "Roll right — wings level.";
  if (t.pitchDeg > 10) return "Ease the nose down to the horizon.";
  if (t.pitchDeg < -10) return "Raise the nose to the horizon.";
  return "Hold it steady.";
}

function buildLesson(id: TrainingLessonId): LessonStep[] {
  switch (id) {
    case "takeoff":
      return [
        {
          text: "Throttle to full — hold W, or Space for afterburner.",
          check: (t) => t.throttle > 0.85,
          hint: () => "Push the throttle all the way up."
        },
        {
          text: "Accelerate — track the centreline with gentle rudder (Q/E).",
          check: (t) => t.speed > t.takeoffSpeed * 0.5,
          hint: (t) => {
            if (t.runwayHeadingDeg === undefined) return "Keep it straight and let the speed build.";
            const error = signedHeadingErrorDeg(t.runwayHeadingDeg, t.headingDeg);
            if (error > 6) return "Drifting left — a touch of right rudder.";
            if (error < -6) return "Drifting right — a touch of left rudder.";
            return "Keep it straight and let the speed build.";
          }
        },
        {
          text: "Rotate — ease the nose up and let the aircraft fly off.",
          check: (t) => !t.landed,
          hint: (t) =>
            t.speed < t.takeoffSpeed * 0.55
              ? "A little more speed before pulling."
              : "Ease the stick back — smooth, not snatched."
        },
        {
          text: "Positive climb — hold the nose 10–15° up.",
          check: (t) => t.verticalSpeed > 6 && t.altitudeAGL > 100,
          hold: 2,
          hint: (t) =>
            t.pitchDeg > 25
              ? "Too steep — ease off before the speed decays."
              : "Keep a steady nose-up attitude and climb."
        },
        {
          text: "Clean up — gear up (G).",
          check: (t) => !t.gearDown && t.altitudeAGL > 120,
          hint: () => "Raise the landing gear with G."
        }
      ];
    case "basic-flight":
      return [
        {
          text: "Hold wings level with the nose on the horizon.",
          check: (t) => Math.abs(t.rollDeg) < 7 && Math.abs(t.pitchDeg) < 7,
          hold: 4,
          hint: levelHint
        },
        {
          text: "Bank left to about 30° and hold the turn.",
          check: (t) => t.rollDeg < -20 && t.rollDeg > -42,
          hold: 3,
          hint: (t) =>
            t.rollDeg < -45 ? "Too steep — shallow it out." : "Roll left with ← and hold."
        },
        {
          text: "Roll back to wings level.",
          check: (t) => Math.abs(t.rollDeg) < 7,
          hold: 2,
          hint: levelHint
        },
        {
          text: "Now bank right to about 30° and hold.",
          check: (t) => t.rollDeg > 20 && t.rollDeg < 42,
          hold: 3,
          hint: (t) =>
            t.rollDeg > 45 ? "Too steep — shallow it out." : "Roll right with → and hold."
        },
        {
          text: "Level off — wings level, nose on the horizon.",
          check: (t) => Math.abs(t.rollDeg) < 7 && Math.abs(t.pitchDeg) < 10,
          hold: 2,
          hint: levelHint
        }
      ];
    case "roll":
      return [
        {
          text: "Set up: wings level, at least 140 m/s.",
          check: (t) => Math.abs(t.rollDeg) < 10 && t.speed > 140,
          hold: 1.5,
          hint: (t) => (t.speed <= 140 ? "More speed — lower the nose or add power." : levelHint(t))
        },
        {
          text: "Full aileron — roll all the way through 360°.",
          check: (t, s) => {
            s.rollAccum += Math.abs(angularDelta(t.rollDeg, s.previousRoll));
            s.previousRoll = t.rollDeg;
            return s.rollAccum >= 330;
          },
          hint: () => "Commit to it — hold full A or D until the horizon comes back around."
        },
        {
          text: "Recover — wings level.",
          check: (t) => Math.abs(t.rollDeg) < 10,
          hold: 1.5,
          hint: levelHint
        }
      ];
    case "loop":
      return [
        {
          text: "Set up: wings level, full power, at least 200 m/s.",
          check: (t) => Math.abs(t.rollDeg) < 10 && t.speed > 200 && t.throttle > 0.85,
          hold: 1.5,
          hint: (t) =>
            t.speed <= 200
              ? "Energy first — full throttle, nose down if you need it."
              : levelHint(t)
        },
        {
          text: "Pull up firmly — take the nose past 45°.",
          check: (t) => t.pitchDeg > 45,
          hint: () => "Pull — a loop needs a committed, steady pull."
        },
        {
          text: "Over the top — keep the pull through inverted.",
          check: (t, s) => {
            if (Math.abs(t.rollDeg) > 135) s.apexSeen = true;
            return s.apexSeen;
          },
          hint: () => "Keep pulling — do not relax over the top."
        },
        {
          text: "Complete the circle — recover to level flight.",
          check: (t) => Math.abs(t.pitchDeg) < 12 && Math.abs(t.rollDeg) < 15,
          hold: 1.5,
          hint: (t) =>
            t.speed > 300 ? "Ease the pull as the speed builds on the down-line." : levelHint(t)
        }
      ];
    case "high-g-turn":
      return [
        {
          text: "Roll into a steep bank — 70° or more.",
          check: (t) => Math.abs(t.rollDeg) > 65,
          hint: () => "Roll harder — a high-G turn is nearly knife-edge."
        },
        {
          text: "Pull hard — hold more than 4 G in the turn.",
          check: (t) => t.gForce > 4 && Math.abs(t.rollDeg) > 55,
          hold: 2.5,
          hint: (t) =>
            t.gForce <= 4 ? "Pull harder into the turn." : "Keep the bank in — don't let it shallow."
        },
        {
          text: "Carry the turn through 180° of heading.",
          check: (t, s) => {
            if (Math.abs(t.rollDeg) > 45) {
              s.headingAccum += Math.abs(angularDelta(t.headingDeg, s.previousHeading));
            }
            s.previousHeading = t.headingDeg;
            return s.headingAccum >= 150;
          },
          hint: () => "Stay in the turn — watch the heading come around."
        },
        {
          text: "Roll out and unload.",
          check: (t) => Math.abs(t.rollDeg) < 10 && t.gForce < 2,
          hold: 1.5,
          hint: levelHint
        }
      ];
    case "stall-recovery":
      return [
        {
          text: "Throttle back and raise the nose — bleed the speed off.",
          check: (t) => t.pitchDeg > 12 && t.throttle < 0.35,
          hint: (t) =>
            t.throttle >= 0.35 ? "Throttle to idle first." : "Hold the nose up and let it slow."
        },
        {
          text: "Hold it there until the wing stalls.",
          check: (t) => t.stalled,
          hint: () => "Keep the nose up — feel for the buffet."
        },
        {
          text: "Recover: stick forward, full power.",
          check: (t) => !t.stalled && t.pitchDeg < 5 && t.throttle > 0.7,
          hint: (t) =>
            t.altitudeAGL < 500
              ? "Height is critical — nose down, full power, now."
              : "Unload the wing: nose down and power up."
        },
        {
          text: "Regain flying speed and level off.",
          check: (t) => t.speed > 120 && Math.abs(t.pitchDeg) < 10 && !t.stalled,
          hold: 2,
          hint: () => "Let the speed build, then ease level."
        }
      ];
    case "cobra":
      return [
        {
          text: "Set up: 120–250 m/s in Direct law (hold Shift or press L).",
          check: (t) => t.speed > 120 && t.speed < 250 && t.directLaw,
          hold: 1,
          hint: (t) =>
            !t.directLaw
              ? "The Cobra needs Direct law — hold Shift."
              : t.speed >= 250
                ? "Too fast — ease the throttle back."
                : "A little more speed."
        },
        {
          text: "Snap the stick full aft — take the nose past 50°.",
          check: (t) => t.pitchDeg > 50 || t.alphaDeg > 40,
          hint: () => "Full aft stick, decisively — this is a dynamic pitch-up."
        },
        {
          text: "Unload — stick forward, let the nose fall through.",
          check: (t) => t.pitchDeg < 20,
          hint: () => "Release and push — get the wing flying again."
        },
        {
          text: "Stabilise — level flight, power up.",
          check: (t) => Math.abs(t.pitchDeg) < 10 && t.speed > 100,
          hold: 2,
          hint: () => "Power up and settle on the horizon."
        }
      ];
    case "landing":
      return [
        {
          text: "Configure: gear down (G), slow below 120 m/s.",
          check: (t) => t.gearDown && t.speed < 120,
          hint: (t) => (!t.gearDown ? "Gear down with G." : "Bleed the speed off — brakes (B) help.")
        },
        {
          text: "Align with the runway heading.",
          check: (t) =>
            t.runwayHeadingDeg === undefined
            || Math.abs(signedHeadingErrorDeg(t.runwayHeadingDeg, t.headingDeg)) < 8,
          hold: 2,
          hint: (t) => {
            if (t.runwayHeadingDeg === undefined) return "Line up with the runway.";
            const error = signedHeadingErrorDeg(t.runwayHeadingDeg, t.headingDeg);
            return error > 0 ? "Turn right onto the runway heading." : "Turn left onto the runway heading.";
          }
        },
        {
          text: "Capture the glidepath — a steady 3° descent.",
          check: (t) =>
            t.verticalSpeed < -1
            && t.verticalSpeed > -9
            && (t.glideslopeDev === undefined || Math.abs(t.glideslopeDev) < 0.7),
          hold: 3,
          hint: (t) => {
            if (t.glideslopeDev !== undefined && t.glideslopeDev > 0.7) return "High — reduce power, descend.";
            if (t.glideslopeDev !== undefined && t.glideslopeDev < -0.7) return "Low — add power, shallow the descent.";
            return "Settle into a gentle, constant descent.";
          }
        },
        {
          text: "Short final — steady 70–95 m/s.",
          check: (t) => t.speed > 60 && t.speed < 95 && t.altitudeAGL < 200,
          hint: (t) => (t.speed >= 95 ? "Too fast for the flare — ease the power." : "Hold the approach speed.")
        },
        {
          text: "Flare — ease the descent just above the runway.",
          check: (t) => t.altitudeAGL < 15 && t.verticalSpeed > -4,
          hint: () => "Eyes at the far end — ease the stick back and let it settle."
        },
        {
          text: "Touchdown.",
          check: (t) => t.landed,
          hint: () => "Hold the attitude — let the mains touch first."
        },
        {
          text: "Brake to taxi speed (B).",
          check: (t) => t.landed && t.speed < 15,
          hint: () => "Brakes on, track the centreline."
        }
      ];
  }
}

/** Time-scripted demonstration profiles, flown through the real physics. */
type DemoStage = "position" | "execute" | "recover";

const DEMO_TIME_LIMIT = 55;

export class TrainingDirector {
  private lesson: TrainingLessonId | null = null;
  private steps: LessonStep[] = [];
  private phase: TrainingPhase = "briefing";
  private stepIndex = 0;
  private scratch = freshScratch();
  private holdTimer = 0;
  private phaseElapsed = 0;
  private hint = "";
  private hintWasActive = false;
  private corrections = 0;
  private passed: boolean | null = null;

  private demoStage: DemoStage = "position";
  private demoElapsed = 0;
  private demoStable = 0;

  begin(lesson: TrainingLessonId): void {
    this.lesson = lesson;
    this.steps = buildLesson(lesson);
    this.phase = "briefing";
    this.stepIndex = 0;
    this.scratch = freshScratch();
    this.holdTimer = 0;
    this.phaseElapsed = 0;
    this.hint = "";
    this.hintWasActive = false;
    this.corrections = 0;
    this.passed = null;
    this.demoStage = "position";
    this.demoElapsed = 0;
    this.demoStable = 0;
  }

  stop(): void {
    this.lesson = null;
  }

  get active(): boolean {
    return this.lesson !== null;
  }

  update(t: TrainingTelemetry): TrainingUpdate | null {
    if (!this.lesson) return null;
    this.phaseElapsed += t.dt;

    const info = TRAINING_LESSONS.find((entry) => entry.id === this.lesson)!;

    if (this.phase === "briefing") {
      // A short readable pause, then either the demonstration or the player.
      if (this.phaseElapsed > 5) {
        this.phase = info.demo ? "demo" : "practice";
        this.phaseElapsed = 0;
      }
      return this.report(
        info.demo
          ? `${info.name}: watch the demonstration first. ${info.entry}`
          : `${info.name}: ${info.summary} ${info.entry}`,
        null
      );
    }

    if (this.phase === "demo") {
      const input = this.updateDemo(t);
      if (input === null) {
        this.phase = "practice";
        this.phaseElapsed = 0;
        this.stepIndex = 0;
        this.scratch = freshScratch();
        this.holdTimer = 0;
        return this.report("Your aircraft — repeat the maneuver.", null);
      }
      return this.report(this.demoInstruction(), input);
    }

    if (this.phase === "practice") {
      const step = this.steps[this.stepIndex];
      const satisfied = step.check(t, this.scratch);
      if (satisfied) {
        this.holdTimer += t.dt;
        this.setHint("");
        if (this.holdTimer >= (step.hold ?? 0)) {
          this.stepIndex += 1;
          this.holdTimer = 0;
          this.scratch = freshScratch();
          if (this.stepIndex >= this.steps.length) {
            this.phase = "debrief";
            this.phaseElapsed = 0;
            this.passed = true;
          }
        }
      } else {
        this.holdTimer = 0;
        this.setHint(step.hint?.(t, this.scratch) ?? "");
      }
      if (this.phase === "debrief") return this.report(this.debriefText(), null);
      const active = this.steps[this.stepIndex];
      return this.report(active.text, null);
    }

    // Debrief holds until the player ends the lesson or starts another.
    return this.report(this.debriefText(), null);
  }

  /**
   * Fly the demonstration through the normal control system.
   *
   * Three stages: get the aircraft into the maneuver's entry window, run the
   * scripted maneuver, then recover to level flight and hand over. A hard time
   * limit guarantees the player always gets the aircraft back.
   */
  private updateDemo(t: TrainingTelemetry): FlightInput | null {
    this.demoElapsed += t.dt;
    if (this.demoElapsed > DEMO_TIME_LIMIT) return null;

    const input = neutralInput();
    input.throttle = throttleAxis(t.throttle, 0.9);

    if (this.demoStage === "position") {
      // Level out and gather the entry speed/height the lesson needs.
      const targetSpeed = this.lesson === "loop" ? 230 : this.lesson === "cobra" ? 170 : 170;
      const wantClimb = t.altitudeAGL < (this.lesson === "loop" ? 1_200 : 800);
      input.roll = THREE.MathUtils.clamp(-t.rollDeg / 45, -0.4, 0.4);
      input.pitch = THREE.MathUtils.clamp(
        ((wantClimb ? 14 : 0) - t.verticalSpeed) / 60,
        -0.25,
        0.3
      );
      input.afterburner = t.speed < targetSpeed - 20;
      input.throttle = throttleAxis(t.throttle, t.speed > targetSpeed + 30 ? 0.55 : 1);

      const ready = !wantClimb
        && Math.abs(t.rollDeg) < 8
        && t.speed > (this.lesson === "loop" ? 210 : this.lesson === "cobra" ? 130 : 150)
        && (this.lesson !== "cobra" || t.speed < 240);
      if (ready) {
        this.demoStage = "execute";
        this.demoElapsed = 0;
      }
      return input;
    }

    if (this.demoStage === "execute") {
      if (this.lesson === "roll") {
        if (this.demoElapsed < 0.4) {
          // A beat of level flight so the entry reads clearly.
        } else if (this.demoElapsed < 2.1) {
          input.roll = 1;
          input.directLaw = true;
        } else {
          this.demoStage = "recover";
          this.demoElapsed = 0;
        }
      } else if (this.lesson === "loop") {
        input.pitch = 0.82;
        input.afterburner = true;
        input.throttle = throttleAxis(t.throttle, 1);
        if (Math.abs(t.rollDeg) > 135) this.scratch.apexSeen = true;
        const completed = this.scratch.apexSeen && Math.abs(t.pitchDeg) < 15 && Math.abs(t.rollDeg) < 45;
        if (completed || this.demoElapsed > 20) {
          this.demoStage = "recover";
          this.demoElapsed = 0;
        }
      } else if (this.lesson === "cobra") {
        input.directLaw = true;
        if (this.demoElapsed < 1.2) {
          input.pitch = 1;
        } else if (this.demoElapsed < 2.2) {
          input.pitch = -0.25;
        } else {
          this.demoStage = "recover";
          this.demoElapsed = 0;
        }
      } else {
        this.demoStage = "recover";
        this.demoElapsed = 0;
      }
      return input;
    }

    // Recover: wings level, vertical speed to zero, then hand over once stable.
    input.roll = THREE.MathUtils.clamp(-t.rollDeg / 40, -0.5, 0.5);
    input.pitch = THREE.MathUtils.clamp(-t.verticalSpeed / 55, -0.25, 0.3);
    const stable = Math.abs(t.rollDeg) < 8 && Math.abs(t.pitchDeg) < 10;
    this.demoStable = stable ? this.demoStable + t.dt : 0;
    if (this.demoStable > 1.5) return null;
    return input;
  }

  private demoInstruction(): string {
    const name = TRAINING_LESSONS.find((entry) => entry.id === this.lesson)?.name ?? "";
    if (this.demoStage === "position") return `Demonstration · positioning for the ${name.toLowerCase()}.`;
    if (this.demoStage === "execute") return `Demonstration · ${name.toLowerCase()} — watch the control rhythm.`;
    return "Demonstration · recovering to level flight.";
  }

  private setHint(hint: string): void {
    const active = hint.length > 0;
    // Grade on corrections *started*, not frames spent off-profile, so one
    // long wander costs the same as one brief one.
    if (active && !this.hintWasActive) this.corrections += 1;
    this.hintWasActive = active;
    this.hint = hint;
  }

  private debriefText(): string {
    const score = this.score();
    if (score >= 90) return `Lesson complete — ${score}/100. Instructor-grade. Pick another lesson when ready.`;
    if (score >= 70) return `Lesson complete — ${score}/100. Solid. Repeat it to smooth out the corrections.`;
    return `Lesson complete — ${score}/100. You got through it; fly it again for a cleaner run.`;
  }

  private score(): number {
    return Math.max(40, 100 - this.corrections * 6);
  }

  private report(instruction: string, input: FlightInput | null): TrainingUpdate {
    const stepCount = this.steps.length;
    const holdFraction =
      this.phase === "practice" && this.stepIndex < stepCount
        ? THREE.MathUtils.clamp(
            this.holdTimer / Math.max(0.001, this.steps[this.stepIndex].hold ?? 0.001),
            0,
            1
          )
        : 0;
    const progress =
      this.phase === "debrief"
        ? 1
        : this.phase === "practice"
          ? THREE.MathUtils.clamp((this.stepIndex + holdFraction) / stepCount, 0, 1)
          : 0;
    return {
      lesson: this.lesson!,
      phase: this.phase,
      stepIndex: Math.min(this.stepIndex, stepCount - 1),
      stepCount,
      instruction,
      hint: this.phase === "practice" ? this.hint : "",
      progress,
      passed: this.passed,
      score: this.phase === "debrief" ? this.score() : 0,
      input
    };
  }
}
