import * as THREE from "three";
import type { FlightInput } from "../aircraft/FlightDynamics";
import type { ZenFlightMode, ZenFlightPhase } from "./store";

export interface ZenAutopilotTelemetry {
  mode: ZenFlightMode;
  dt: number;
  speed: number;
  takeoffSpeed: number;
  throttle: number;
  landed: boolean;
  altitudeAGL: number;
  verticalSpeed: number;
  headingDeg: number;
  bearingDeg: number;
  runwayHeadingDeg?: number;
  distanceMeters: number;
  rollDeg: number;
  /** Current Mach — the opener holds until the pass has actually gone through. */
  mach: number;
}

/**
 * Height above the ground for the opening pass, metres.
 *
 * Low enough to be a display pass over the city rather than a departure, high
 * enough to clear the buildings the aircraft is flying between.
 */
const FLYBY_ALTITUDE = 320;

/** Fastest entry at which a Cobra still reads as a Cobra, m/s. */
const COBRA_MAX_ENTRY_SPEED = 260;

/** Shortest route that still has room for an opening pass, metres. */
const FLYBY_MINIMUM_ROUTE = 80_000;

export interface ZenAutopilotCommand {
  input: FlightInput;
  phase: ZenFlightPhase;
  progress: number;
  message: string;
  gearDown: boolean;
}

/** Stick command produced by one airshow maneuver. */
interface ManeuverCommand {
  pitch: number;
  roll: number;
  yaw: number;
  directLaw: boolean;
  message: string;
}

export function signedHeadingError(targetDeg: number, currentDeg: number): number {
  return ((targetDeg - currentDeg + 540) % 360) - 180;
}

function throttleAxis(current: number, target: number): number {
  const error = target - current;
  return Math.abs(error) < 0.025 ? 0 : THREE.MathUtils.clamp(error * 3.2, -1, 1);
}

/**
 * Deterministic, bounded flight director for hands-off scenic routes.
 *
 * It deliberately outputs the same pilot controls a human uses rather than
 * teleporting or writing aircraft attitude. The normal aerodynamics, landing
 * gear, terrain contact and fly-by-wire remain authoritative.
 */
export class ZenAutopilot {
  private phase: ZenFlightPhase = "idle";
  private initialDistance = 1;
  private elapsed = 0;
  private phaseElapsed = 0;
  private showcaseDirection = 1;
  private showcaseComplete = false;
  private smoothPitch = 0;
  private smoothRoll = 0;
  private smoothYaw = 0;
  private altitudeReference = Number.NaN;

  // ── Airshow scheduler ───────────────────────────────────────────────────────
  // Cruise is not a straight line: the aircraft runs a repeating repertoire of
  // aerobatics — rolls, banking passes, a knife-edge slide — the way a carrier
  // airshow demonstrator does, then settles back onto the route between them.
  private maneuverTimer = 0;
  private maneuverDuration = 0;
  private maneuverCooldown = 16;
  private maneuverIndex = 0;
  private maneuverName = "";
  private maneuvering = false;
  /** Set once the opening pass has actually gone through the barrier. */
  private flybySupersonic = false;

  begin(distanceMeters: number, latitude: number, longitude: number): void {
    this.phase = "takeoff";
    this.initialDistance = Math.max(1, distanceMeters);
    this.elapsed = 0;
    this.phaseElapsed = 0;
    this.showcaseComplete = false;
    this.smoothPitch = 0;
    this.smoothRoll = 0;
    this.smoothYaw = 0;
    this.altitudeReference = Number.NaN;
    this.maneuverTimer = 0;
    this.maneuverDuration = 0;
    this.maneuverCooldown = 16;
    this.maneuverIndex = 0;
    this.maneuverName = "";
    this.maneuvering = false;
    this.flybySupersonic = false;
    // Stable pseudo-random variation per destination; repeatable for testing.
    this.showcaseDirection = Math.sin(latitude * 12.9898 + longitude * 78.233) >= 0 ? 1 : -1;
  }

  stop(): void {
    this.phase = "idle";
    this.smoothPitch = 0;
    this.smoothRoll = 0;
    this.smoothYaw = 0;
    this.altitudeReference = Number.NaN;
    this.maneuverTimer = 0;
    this.maneuvering = false;
  }

  get currentPhase(): ZenFlightPhase {
    return this.phase;
  }

  private transition(next: ZenFlightPhase): void {
    if (next === this.phase) return;
    this.phase = next;
    this.phaseElapsed = 0;
  }

  /**
   * The airshow scheduler.
   *
   * Only runs in cruise with height and distance to spare, so it never fights
   * takeoff, the approach, or terrain clearance. It alternates a bounded
   * maneuver with a rest interval and returns the stick command for the current
   * maneuver, or null when the aircraft should just fly the route.
   */
  private updateAirshow(telemetry: ZenAutopilotTelemetry): ManeuverCommand | null {
    const eligible = this.phase === "cruise"
      && telemetry.altitudeAGL > 2_800
      && telemetry.distanceMeters > 40_000;
    if (!eligible) {
      this.maneuverTimer = 0;
      this.maneuvering = false;
      // Give a little breathing room after re-entering cruise before the next one.
      if (this.maneuverCooldown < 6) this.maneuverCooldown = 6;
      return null;
    }

    if (this.maneuverTimer > 0) {
      this.maneuverTimer = Math.max(0, this.maneuverTimer - telemetry.dt);
      this.maneuvering = this.maneuverTimer > 0;
      return this.maneuverCommand(telemetry);
    }

    this.maneuvering = false;
    this.maneuverCooldown -= telemetry.dt;
    if (this.maneuverCooldown <= 0) {
      this.startManeuver(telemetry.speed);
      this.maneuverTimer = this.maneuverDuration;
      this.maneuvering = true;
      return this.maneuverCommand(telemetry);
    }
    return null;
  }

  /** Choose the next maneuver in the repertoire and arm its timer. */
  private startManeuver(speed = 0): void {
    const kinds: { name: string; duration: number }[] = [
      { name: "aileron-roll", duration: 1.8 },
      { name: "high-bank-pass", duration: 5 },
      { name: "cobra", duration: 4.2 },
      { name: "barrel-roll", duration: 3 },
      { name: "knife-edge-slide", duration: 3.4 },
      { name: "diving-cobra", duration: 5.2 }
    ];
    let kind = kinds[this.maneuverIndex % kinds.length];
    // A Cobra is a low-speed manoeuvre: it works because the airframe can be
    // dragged past the stall and still recover, and at cruise speed the same
    // input is simply a very high-G pull. Fall through to the roll rather
    // than performing something that would not read as a Cobra at all.
    const cobra = kind.name === "cobra" || kind.name === "diving-cobra";
    if (cobra && speed > COBRA_MAX_ENTRY_SPEED) {
      kind = kinds[0];
    }
    this.maneuverName = kind.name;
    this.maneuverDuration = kind.duration;
    this.maneuverIndex += 1;
    // A varied but deterministic rest before the next one.
    this.maneuverCooldown = 12 + (this.maneuverIndex % 3) * 4;
  }

  /** The stick command for the maneuver currently running. */
  private maneuverCommand(telemetry: ZenAutopilotTelemetry): ManeuverCommand {
    const dir = this.showcaseDirection;
    const progress = this.maneuverDuration > 0
      ? 1 - this.maneuverTimer / this.maneuverDuration
      : 1;
    switch (this.maneuverName) {
      case "barrel-roll":
        return {
          // A steady roll with a pull that peaks mid-maneuver: a rolling arc, not
          // a flat aileron roll.
          pitch: 0.16 + 0.16 * Math.sin(progress * Math.PI),
          roll: dir * 0.85,
          yaw: 0,
          directLaw: true,
          message: "Showcase · barrel roll"
        };
      case "high-bank-pass": {
        // Roll into a steep sustained bank and hold it — a sweeping banking pass.
        // Left in normal law so envelope protection keeps it honest.
        const targetBank = 58 * dir;
        return {
          pitch: 0.13,
          roll: THREE.MathUtils.clamp((targetBank - telemetry.rollDeg) / 45, -0.35, 0.35),
          yaw: 0,
          directLaw: false,
          message: "Showcase · high-bank pass"
        };
      }
      case "cobra": {
        // Pugachev's Cobra. Direct law throughout, because the whole point is
        // to fly past the alpha limit the protections exist to prevent — snap
        // the nose up beyond the vertical, let it hang while the aircraft
        // keeps travelling along its old flight path, then unload and let the
        // nose fall back through to level.
        //
        // Written as a time profile rather than a closed loop: it is a
        // departure from controlled flight by definition, so there is no
        // attitude to hold and nothing to servo against. The recovery push is
        // what makes it a manoeuvre instead of a crash.
        const pull = progress < 0.34;
        const hang = progress >= 0.34 && progress < 0.55;
        return {
          pitch: pull ? 1 : hang ? 0.25 : -0.55,
          roll: THREE.MathUtils.clamp(-telemetry.rollDeg / 45, -0.3, 0.3),
          yaw: 0,
          directLaw: true,
          message: pull
            ? "Showcase · Cobra — full aft stick"
            : hang
              ? "Showcase · Cobra — hanging on the airframe"
              : "Showcase · Cobra — unloading"
        };
      }
      case "diving-cobra": {
        // The falling-leaf variant: push over into a dive to build the energy,
        // then pull the same high-alpha snap out of it. Reads as the aircraft
        // catching itself out of a fall, which is the shot.
        const dive = progress < 0.4;
        const snap = progress >= 0.4 && progress < 0.72;
        return {
          pitch: dive ? -0.5 : snap ? 1 : -0.3,
          roll: THREE.MathUtils.clamp(-telemetry.rollDeg / 45, -0.35, 0.35),
          yaw: 0,
          directLaw: true,
          message: dive
            ? "Showcase · diving entry"
            : snap
              ? "Showcase · Cobra out of the dive"
              : "Showcase · recovering to level"
        };
      }
      case "knife-edge-slide": {
        // Steep bank with top rudder holding the nose up: the aircraft slides
        // across the sky nearly on its side.
        const targetBank = 72 * dir;
        return {
          pitch: 0.05,
          roll: THREE.MathUtils.clamp((targetBank - telemetry.rollDeg) / 45, -0.4, 0.4),
          yaw: dir * 0.45,
          directLaw: true,
          message: "Showcase · knife-edge slide"
        };
      }
      default:
        return {
          pitch: 0.06,
          roll: dir,
          yaw: 0,
          directLaw: true,
          message: "Showcase · aileron roll"
        };
    }
  }

  update(telemetry: ZenAutopilotTelemetry): ZenAutopilotCommand {
    this.elapsed += telemetry.dt;
    this.phaseElapsed += telemetry.dt;
    const routeProgress = THREE.MathUtils.clamp(
      1 - telemetry.distanceMeters / this.initialDistance,
      0,
      1
    );

    if (this.phase === "idle") this.transition("takeoff");

    // ── The opener ────────────────────────────────────────────────────────
    // Leaving the runway straight into a cruise climb is a competent
    // departure and a dull one. A display starts with the crowd-pleaser: gear
    // up, stay low, run the burner up along the departure heading and go
    // through the barrier over the city, then pull up into the climb. The
    // vapour cone and the boom take care of themselves once the aircraft is
    // actually fast enough, because both key off real Mach.
    if (this.phase === "takeoff" && (!telemetry.landed || telemetry.altitudeAGL > 25)) {
      // A display pass needs somewhere to fly afterwards. On a short hop it
      // would spend the whole route accelerating away from a destination that
      // is already in sight, so those simply climb out.
      this.transition(this.initialDistance > FLYBY_MINIMUM_ROUTE ? "flyby" : "climb");
    }
    if (this.phase === "flyby") {
      // Held until it has been genuinely supersonic (or long enough that a
      // slower aircraft is not stuck down here forever), then climb away.
      if (telemetry.mach > 1.02) this.flybySupersonic = true;
      const done = this.flybySupersonic
        ? this.phaseElapsed > 4
        : this.phaseElapsed > 55;
      if (done) this.transition("climb");
    }
    if (this.phase === "climb" && telemetry.altitudeAGL > 2_700) this.transition("cruise");

    if (
      telemetry.mode === "airport" &&
      telemetry.distanceMeters < 60_000 &&
      (
        this.phase === "cruise"
        || this.phase === "approach"
        || (this.phase === "climb" && telemetry.altitudeAGL > 500)
      )
    ) {
      this.transition(telemetry.distanceMeters < 12_000 ? "landing" : "approach");
    }
    if (telemetry.mode === "overfly" && telemetry.distanceMeters < 6_000) {
      this.transition("sightseeing");
    }
    if (this.phase === "landing" && telemetry.landed && telemetry.speed < 4) {
      this.transition("parked");
    }
    if (
      this.phase === "cruise" &&
      !this.showcaseComplete &&
      this.elapsed > 70 &&
      telemetry.altitudeAGL > 4_500 &&
      telemetry.distanceMeters > 250_000
    ) {
      this.transition("showcase");
    }
    if (this.phase === "showcase" && this.phaseElapsed > 11) {
      this.showcaseComplete = true;
      this.transition("cruise");
    }

    // ── Heading target ────────────────────────────────────────────────────────
    // On the runway and in the initial climb the aircraft flies the runway
    // heading, not the great-circle bearing to the destination. Turning on
    // course the instant the wheels leave is what made the departure look
    // sloppy: the aircraft rolled into a route intercept while it was still
    // over the runway. A real departure — and a good-looking one — climbs
    // straight ahead first and turns on course once it is established.
    let headingTarget = telemetry.bearingDeg;
    if (telemetry.runwayHeadingDeg !== undefined) {
      if (this.phase === "landing") {
        headingTarget = telemetry.runwayHeadingDeg;
      } else if (this.phase === "takeoff" || this.phase === "flyby") {
        // The roll and the opening pass both run straight down the runway
        // heading. Turning on course is what the climb *after* the pass is
        // for. Without this the aircraft rolled toward the destination the
        // instant it was airborne — banking hard over the threshold at 26 ft,
        // which is both the ugliest possible departure and not a flyby.
        headingTarget = telemetry.runwayHeadingDeg;
      } else if (this.phase === "climb") {
        const established = THREE.MathUtils.smoothstep(telemetry.altitudeAGL, 400, 1_500);
        headingTarget = telemetry.runwayHeadingDeg
          + signedHeadingError(telemetry.bearingDeg, telemetry.runwayHeadingDeg) * established;
      }
    }
    const headingError = signedHeadingError(headingTarget, telemetry.headingDeg);
    // Route turns are bank-angle controlled, not open-loop stick commands.
    // This prevents a large intercontinental bearing change from winding the
    // aircraft into a steep sustained spiral while still converging smoothly.
    const desiredBankDeg = THREE.MathUtils.clamp(headingError * 0.34, -22, 22);
    const navigationRoll = THREE.MathUtils.clamp(
      (desiredBankDeg - telemetry.rollDeg) / 42,
      -0.18,
      0.18
    );
    const navigationYaw = THREE.MathUtils.clamp(headingError / 240, -0.1, 0.1);

    let targetAltitude = Math.min(9_000, Math.max(3_200, this.initialDistance / 650));
    let targetThrottle = 0.78;
    let pitch = 0;
    let roll = navigationRoll;
    let yaw = navigationYaw;
    let brake = false;
    let afterburner = false;
    let directLaw = false;
    let gearDown = false;
    let message = "ATC route capture · navigating to destination";

    if (this.phase === "takeoff") {
      // Rotate at a realistic fraction of the (arcade-high) rated takeoff speed
      // so the aircraft leaves the ground at a sensible ~130 kt rather than
      // running most of the runway first. The ground rotation cap in the
      // fly-by-wire turns this into a clean nose-up, not a launch.
      const rotateSpeed = telemetry.takeoffSpeed * 0.58;
      targetThrottle = 1;
      afterburner = telemetry.speed > telemetry.takeoffSpeed * 0.32;

      // ── Centreline tracking ────────────────────────────────────────────────
      // The ground roll used to command roll = yaw = 0 outright, which is not
      // "hold the centreline" — it is "apply no correction at all". Any
      // starting misalignment or crosswind therefore survived the entire roll
      // and the aircraft departed pointing wherever it happened to be. These
      // are closed loops on the runway heading and on wings-level: gentle
      // gains, because this is nose-wheel steering on a jet accelerating hard,
      // and a snatched correction is as ugly as no correction at all.
      const runwayHeading = telemetry.runwayHeadingDeg ?? telemetry.headingDeg;
      const trackError = signedHeadingError(runwayHeading, telemetry.headingDeg);
      yaw = THREE.MathUtils.clamp(trackError * 0.05, -0.45, 0.45);
      roll = THREE.MathUtils.clamp(-telemetry.rollDeg / 30, -0.3, 0.3);

      // Rotation is a ramp, not a step: the nose comes up over the ~12 m/s
      // above rotate speed rather than snapping to a fixed demand the frame
      // the threshold is crossed.
      const rotation = THREE.MathUtils.smoothstep(telemetry.speed, rotateSpeed, rotateSpeed + 12);
      pitch = 0.34 * rotation;
      gearDown = true;
      message = rotation <= 0
        ? "Tower cleared takeoff · tracking the centreline"
        : "Rotate · positive climb established";
    } else if (this.phase === "flyby") {
      // Low, level and accelerating hard. Height is held by the altitude
      // director below against a deliberately low reference; everything here
      // is about energy.
      targetAltitude = FLYBY_ALTITUDE;
      targetThrottle = 1;
      afterburner = true;
      gearDown = false;
      message = telemetry.mach > 1
        ? "Supersonic pass · vapour cone"
        : "Low-level acceleration run · burner lit";
    } else if (this.phase === "climb") {
      targetAltitude = Math.min(targetAltitude, 5_500);
      targetThrottle = 0.82;
      afterburner = telemetry.altitudeAGL < 350;
      gearDown = telemetry.altitudeAGL < 90;
      message = "Departure control · climbing on prescribed path";
    } else if (this.phase === "showcase") {
      targetAltitude = Math.max(5_200, targetAltitude);
      targetThrottle = 0.72;
      roll = 0.38 * this.showcaseDirection;
      pitch = 0.12;
      yaw = 0;
      directLaw = true;
      message = "High-altitude capability showcase · precision roll";
    } else if (this.phase === "approach" || this.phase === "landing") {
      // Three-degree descent profile, expressed AGL so it follows terrain.
      targetAltitude = Math.max(this.phase === "landing" ? 4 : 90, telemetry.distanceMeters * 0.0524);
      targetThrottle = this.phase === "landing" ? 0.34 : 0.56;
      gearDown = this.phase === "landing" || telemetry.distanceMeters < 20_000;
      message = this.phase === "landing"
        ? "Tower cleared to land · localizer and glidepath captured"
        : "Approach control · descending on three-degree profile";
    } else if (this.phase === "sightseeing") {
      // A fast, low flyby of the point of interest rather than a lazy orbit:
      // down on the deck, on the burner, so it goes through the sound barrier on
      // the way past and the sonic-boom system fires the pass on its own.
      targetAltitude = 420;
      targetThrottle = 0.98;
      afterburner = true;
      roll = 0.14 * this.showcaseDirection;
      yaw = 0.05 * this.showcaseDirection;
      message = "Low-level flyby · afterburner pass";
    } else if (this.phase === "parked") {
      targetAltitude = 0;
      targetThrottle = 0;
      pitch = 0;
      roll = 0;
      yaw = 0;
      gearDown = true;
      brake = true;
      message = "Runway vacated · Zen flight complete";
    } else {
      message = "Area control · smooth cruise and terrain clearance active";
    }

    // ── Airshow overlay ───────────────────────────────────────────────────────
    // While cruising with height and room to spare, run the aerobatic
    // repertoire. It owns the stick outright for the length of a maneuver, so
    // the altitude director below is skipped and the command is passed through
    // crisply rather than servo-filtered.
    const maneuver = this.updateAirshow(telemetry);
    if (maneuver) {
      pitch = maneuver.pitch;
      roll = maneuver.roll;
      yaw = maneuver.yaw;
      directLaw = maneuver.directLaw;
      message = maneuver.message;
    }

    if (!this.maneuvering && !["takeoff", "showcase", "parked"].includes(this.phase)) {
      // The flyby wants the reference planted at its low altitude straight
      // away rather than easing down to it from wherever the climb-out was.
      if (this.phase === "flyby" && !Number.isFinite(this.altitudeReference)) {
        this.altitudeReference = telemetry.altitudeAGL;
      }
      if (!Number.isFinite(this.altitudeReference)) {
        this.altitudeReference = telemetry.altitudeAGL;
      }
      const referenceRate = this.phase === "climb"
        ? 42
        : this.phase === "landing"
          ? 12
          : 24;
      this.altitudeReference += THREE.MathUtils.clamp(
        targetAltitude - this.altitudeReference,
        -referenceRate * telemetry.dt,
        referenceRate * telemetry.dt
      );

      const altitudeError = this.altitudeReference - telemetry.altitudeAGL;
      const desiredVerticalSpeed = THREE.MathUtils.clamp(altitudeError / 16, -18, 18);
      pitch = THREE.MathUtils.clamp(
        (desiredVerticalSpeed - telemetry.verticalSpeed) / 92,
        -0.2,
        0.2
      );
      if (this.phase === "climb") {
        const remaining = targetAltitude - telemetry.altitudeAGL;
        const desiredClimbRate = remaining > 80
          ? THREE.MathUtils.clamp(remaining / 22, 18, 45)
          : THREE.MathUtils.clamp(remaining / 12, -12, 12);
        pitch = THREE.MathUtils.clamp(
          (desiredClimbRate - telemetry.verticalSpeed) / 95,
          -0.1,
          0.18
        );
      }
    }

    // Route/altitude corrections are low-pass filtered like a real flight
    // director and servo. Takeoff rotation and the deliberate showcase remain
    // authoritative; everything else eases into corrections instead of
    // alternating stick commands frame-to-frame.
    const directResponse = this.phase === "takeoff" || this.phase === "showcase"
      || this.phase === "parked" || this.maneuvering;
    const response = directResponse ? 1 : 1 - Math.exp(-telemetry.dt * 2.7);
    const pitchResponse = directResponse ? 1 : 1 - Math.exp(-telemetry.dt * 1.25);
    this.smoothPitch = THREE.MathUtils.lerp(this.smoothPitch, pitch, pitchResponse);
    this.smoothRoll = THREE.MathUtils.lerp(this.smoothRoll, roll, response);
    this.smoothYaw = THREE.MathUtils.lerp(this.smoothYaw, yaw, response);

    return {
      phase: this.phase,
      progress: this.phase === "parked" || this.phase === "sightseeing" ? 1 : routeProgress,
      message,
      gearDown,
      input: {
        pitch: this.smoothPitch,
        roll: this.smoothRoll,
        yaw: this.smoothYaw,
        throttle: throttleAxis(telemetry.throttle, targetThrottle),
        pitchTrim: 0,
        brake,
        afterburner,
        directLaw
      }
    };
  }
}
