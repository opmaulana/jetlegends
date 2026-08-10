import * as THREE from "three";
import { projectDirection, projectPoint, type ScreenPoint } from "./ScreenProjection";

/**
 * Measures whether the shot is actually steady.
 *
 * ## Why measurement, and not another tuning pass
 *
 * "The camera feels shaky" is not a number, and every fix aimed at it is a
 * guess. Worse, the obvious instrument is the wrong one: `CameraController`
 * already caps angular *rate* at 3.5 rad/s, and a camera that alternates
 *
 * ```
 *   +0.15°   −0.14°   +0.16°   −0.15°   …
 * ```
 *
 * every few frames sits three orders of magnitude under that ceiling and still
 * looks terrible. Rate says nothing about jitter; what matters is the
 * *frequency* of the motion and how many *pixels* it moves.
 *
 * So this separates every observed signal into two:
 *
 * ```
 *          raw signal
 *              │
 *              ├──► low-pass  ≈0–2 Hz ──► TREND     the shot being composed
 *              │
 *              └──► raw − trend ────────► JITTER    the defect
 * ```
 *
 * Deliberate camera work — turn following, orbit, FOV breathing, reframing at
 * high alpha — is slow, so it lands almost entirely in the trend. Frame-to-frame
 * correction noise is fast, so it lands almost entirely in the jitter. A camera
 * sweeping smoothly through a 90° turn and a camera vibrating in place are both
 * "moving"; only the second scores here.
 *
 * ## Screen space is the measurement that counts
 *
 * The player cannot see that the camera moved 0.003 m or 0.03°. They can see
 * that the marker moved five pixels left and six right. Every world-space
 * channel below is kept because it says *which layer* is at fault, but the
 * pass/fail numbers are pixels.
 *
 * ## What it must never do
 *
 * Observe only. Nothing here is fed back into the camera, the HUD or the flight
 * model, and the whole thing is inert unless development telemetry is switched
 * on. A monitor that filters what it measures is measuring itself.
 */

/** Above this the residual is jitter rather than composition, Hz. */
export const DEFAULT_TREND_CUTOFF_HZ = 2;

/** Longest window kept, seconds. Everything shorter is a view onto this. */
const HISTORY_SECONDS = 3;
/** 3 s at 240 fps, with headroom for a stutter. */
const HISTORY_CAPACITY = 1024;

/** Screen jitter RMS below which the shot reads as still, px. */
const STABLE_RMS_PX = 0.25;
/** Screen jitter RMS above which it reads as vibrating, px. */
const JITTER_RMS_PX = 0.75;
/** Trend speed above which the shot is deliberately moving, px/s. */
const MOVING_TREND_PX_PER_S = 12;

export type StabilityState = "STABLE" | "MOVING" | "JITTERING";

/** RMS, peak and 95th percentile of one channel over one window. */
export interface JitterStats {
  rms: number;
  peak: number;
  p95: number;
  /** Samples the window was computed from; below ~8 the figures mean little. */
  samples: number;
}

function emptyStats(): JitterStats {
  return { rms: 0, peak: 0, p95: 0, samples: 0 };
}

/**
 * A time-bounded ring of samples.
 *
 * Push is O(1) and allocation-free, which is the only part that runs per frame.
 * The statistics are computed on read — the telemetry panel asks a few times a
 * second, and a sort of at most a thousand doubles there is far cheaper than
 * maintaining sorted order on the hot path.
 */
class RollingWindow {
  private readonly values = new Float64Array(HISTORY_CAPACITY);
  private readonly times = new Float64Array(HISTORY_CAPACITY);
  private head = 0;
  private count = 0;
  /** Scratch for percentile extraction, so `stats` allocates nothing either. */
  private readonly scratch = new Float64Array(HISTORY_CAPACITY);

  push(value: number, time: number): void {
    if (!Number.isFinite(value)) return;
    this.values[this.head] = value;
    this.times[this.head] = time;
    this.head = (this.head + 1) % HISTORY_CAPACITY;
    if (this.count < HISTORY_CAPACITY) this.count += 1;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  /** Statistics over the last `window` seconds ending at `now`. */
  stats(now: number, window: number, out: JitterStats = emptyStats()): JitterStats {
    const cutoff = now - window;
    let sumSq = 0;
    let peak = 0;
    let n = 0;
    for (let i = 0; i < this.count; i += 1) {
      const index = (this.head - 1 - i + HISTORY_CAPACITY * 2) % HISTORY_CAPACITY;
      const time = this.times[index];
      // The ring is filled in time order, so the first sample older than the
      // cutoff means every remaining one is too.
      if (time < cutoff) break;
      const value = Math.abs(this.values[index]);
      sumSq += value * value;
      if (value > peak) peak = value;
      this.scratch[n] = value;
      n += 1;
    }
    if (n === 0) {
      out.rms = 0;
      out.peak = 0;
      out.p95 = 0;
      out.samples = 0;
      return out;
    }
    const slice = this.scratch.subarray(0, n);
    slice.sort();
    out.rms = Math.sqrt(sumSq / n);
    out.peak = peak;
    // Nearest-rank, which is the honest reading for a window this short.
    out.p95 = slice[Math.min(n - 1, Math.floor(n * 0.95))];
    out.samples = n;
    return out;
  }

  /** Sum of the samples in the window, per second. */
  rate(now: number, window: number): number {
    const cutoff = now - window;
    let sum = 0;
    let oldest = now;
    for (let i = 0; i < this.count; i += 1) {
      const index = (this.head - 1 - i + HISTORY_CAPACITY * 2) % HISTORY_CAPACITY;
      const time = this.times[index];
      if (time < cutoff) break;
      sum += this.values[index];
      oldest = time;
    }
    const span = Math.max(1e-3, now - Math.min(oldest, now));
    return sum / Math.min(window, span);
  }
}

/**
 * One signal, split into its slow trend and its fast residual.
 *
 * ## Why this is not a plain low-pass
 *
 * The obvious implementation — one-pole low-pass, subtract — is wrong here, and
 * wrong in the direction that matters most. A first-order filter tracking a
 * *ramp* settles to a constant lag behind it: feed it a camera panning smoothly
 * at 40°/s and the residual is not zero, it is a steady offset proportional to
 * the pan rate. RMS cannot tell that constant offset from genuine vibration, so
 * every smooth sweep — a turn, a loop, exactly the manoeuvres this is meant to
 * clear — scores as severe jitter, and a tuning pass aimed at that number would
 * be chasing an artefact of the instrument.
 *
 * So the trend is an alpha-beta tracker: it estimates level *and* slope, which
 * makes its steady-state error to any constant-rate motion exactly zero. A
 * camera sweeping smoothly through a loop reads as zero jitter. Only what the
 * trend genuinely cannot follow — reversal, oscillation, per-frame correction —
 * survives into the residual.
 *
 * `beta = alpha² / (2 − alpha)` is the critically damped pairing, so the tracker
 * itself cannot ring and add jitter of its own to what it is measuring.
 */
class TrendSplit {
  private level = 0;
  private slope = 0;
  private initialised = false;
  private seedFrames = 0;
  /** d(trend)/dt — how fast the shot is deliberately moving. */
  trendRate = 0;
  /** raw − trend, this frame. */
  jitter = 0;
  /** True once the tracker's own settling transient is over. */
  get ready(): boolean {
    return this.seedFrames > 4;
  }

  reset(): void {
    this.initialised = false;
    this.level = 0;
    this.slope = 0;
    this.seedFrames = 0;
    this.trendRate = 0;
    this.jitter = 0;
  }

  step(raw: number, dt: number, cutoffHz: number): number {
    if (!Number.isFinite(raw)) return this.jitter;
    if (!this.initialised) {
      this.level = raw;
      this.slope = 0;
      this.initialised = true;
      this.seedFrames = 1;
      this.jitter = 0;
      this.trendRate = 0;
      return 0;
    }
    if (!(dt > 0)) return this.jitter;

    const alpha = 1 - Math.exp(-2 * Math.PI * Math.max(0.01, cutoffHz) * dt);
    const beta = (alpha * alpha) / (2 - alpha);

    const predicted = this.level + this.slope * dt;
    const residual = raw - predicted;
    this.level = predicted + alpha * residual;
    this.slope += (beta / dt) * residual;

    this.trendRate = this.slope;
    this.jitter = raw - this.level;
    this.seedFrames += 1;
    return this.jitter;
  }
}

/**
 * A screen-space channel: two axes, split and windowed as a magnitude.
 *
 * Measured as the magnitude of the 2-D residual rather than per axis, because a
 * marker buzzing diagonally is exactly as bad as one buzzing horizontally and
 * two separate axis figures make that easy to miss.
 */
class ScreenChannel {
  private readonly xSplit = new TrendSplit();
  private readonly ySplit = new TrendSplit();
  private readonly window = new RollingWindow();
  /**
   * Sign flips of the residual, which is the shape of the complaint.
   *
   * "+0.15, −0.14, +0.16, −0.15" is the thing being hunted, and RMS alone
   * cannot see the alternation — a slow drift of the same magnitude scores
   * identically. Reversals per second separate the two outright: smooth motion
   * reverses a handful of times a second at most, vibration reverses at some
   * appreciable fraction of the frame rate.
   */
  private readonly reversals = new RollingWindow();
  private lastSignX = 0;
  private lastSignY = 0;
  /** Latest raw screen position, px from centre. */
  x = 0;
  y = 0;
  /** Latest jitter residual, px. */
  jitterX = 0;
  jitterY = 0;
  /** Speed of the deliberate component, px/s. */
  trendSpeed = 0;
  /** Screen velocity and acceleration of the raw signal, px/s and px/s². */
  velocity = 0;
  acceleration = 0;
  private lastX = 0;
  private lastY = 0;
  private lastVelocity = 0;
  private seeded = false;
  private valid = false;

  reset(): void {
    this.xSplit.reset();
    this.ySplit.reset();
    this.window.clear();
    this.reversals.clear();
    this.lastSignX = 0;
    this.lastSignY = 0;
    this.seeded = false;
    this.valid = false;
    this.velocity = 0;
    this.acceleration = 0;
  }

  /** `visible` false marks the sample as a gap rather than a jump to zero. */
  step(x: number, y: number, visible: boolean, dt: number, now: number, cutoffHz: number): void {
    if (!visible || !Number.isFinite(x) || !Number.isFinite(y)) {
      // A marker that has left the frame has no position to speak of. Dropping
      // the filter state is what stops its return from registering as a
      // hundred-pixel jitter spike.
      this.xSplit.reset();
      this.ySplit.reset();
      this.seeded = false;
      this.valid = false;
      this.lastSignX = 0;
      this.lastSignY = 0;
      return;
    }
    this.x = x;
    this.y = y;
    this.jitterX = this.xSplit.step(x, dt, cutoffHz);
    this.jitterY = this.ySplit.step(y, dt, cutoffHz);
    this.trendSpeed = Math.hypot(this.xSplit.trendRate, this.ySplit.trendRate);

    if (this.seeded && dt > 0) {
      const speed = Math.hypot(x - this.lastX, y - this.lastY) / dt;
      this.acceleration = (speed - this.lastVelocity) / dt;
      this.lastVelocity = speed;
      this.velocity = speed;
      // Only once the tracker has a trend worth subtracting; the first frames
      // after a gap are it settling, not the camera misbehaving.
      if (this.xSplit.ready && this.ySplit.ready) {
        this.window.push(Math.hypot(this.jitterX, this.jitterY), now);
        const signX = Math.sign(this.jitterX);
        const signY = Math.sign(this.jitterY);
        const flipped =
          (signX !== 0 && this.lastSignX !== 0 && signX !== this.lastSignX) ||
          (signY !== 0 && this.lastSignY !== 0 && signY !== this.lastSignY);
        this.reversals.push(flipped ? 1 : 0, now);
        if (signX !== 0) this.lastSignX = signX;
        if (signY !== 0) this.lastSignY = signY;
        this.valid = true;
      }
    }
    this.lastX = x;
    this.lastY = y;
    this.seeded = true;
  }

  stats(now: number, window: number, out?: JitterStats): JitterStats {
    if (!this.valid) return out ? Object.assign(out, emptyStats()) : emptyStats();
    return this.window.stats(now, window, out);
  }

  /** Residual sign flips per second — see `reversals`. */
  reversalRate(now: number, window: number): number {
    if (!this.valid) return 0;
    return this.reversals.rate(now, window);
  }
}

/** A single scalar channel — an angular rate, a distance, a jerk. */
class ScalarChannel {
  private readonly split = new TrendSplit();
  private readonly window = new RollingWindow();
  raw = 0;
  jitter = 0;

  reset(): void {
    this.split.reset();
    this.window.clear();
  }

  step(raw: number, dt: number, now: number, cutoffHz: number): void {
    this.raw = raw;
    this.jitter = this.split.step(raw, dt, cutoffHz);
    if (this.split.ready) this.window.push(this.jitter, now);
  }

  stats(now: number, window: number, out?: JitterStats): JitterStats {
    return this.window.stats(now, window, out);
  }
}

/** What the monitor is handed each rendered frame. */
export interface StabilitySampleInput {
  camera: THREE.PerspectiveCamera;
  /** Render-local aircraft position — the same frame the camera lives in. */
  aircraftPosition: THREE.Vector3;
  aircraftQuaternion: THREE.Quaternion;
  /** Authoritative world velocity, exactly as the flight path marker uses it. */
  aircraftVelocity: THREE.Vector3;
  /** Viewport in device-independent pixels; screen figures scale with it. */
  viewportWidth: number;
  viewportHeight: number;
  /**
   * True while the player is actively moving the view.
   *
   * Hand movement is not jitter, and scoring it as jitter would make the
   * measurement worthless during exactly the moments a player is most likely to
   * complain. Marked samples are still recorded, and reported separately.
   */
  playerLookActive?: boolean;
  /** Where the HUD says the marker is, if it differs from the raw projection. */
  displayedFpm?: { x: number; y: number; visible: boolean };
}

/** One channel's readings over both windows. */
export interface ChannelReport {
  oneSecond: JitterStats;
  threeSecond: JitterStats;
  /**
   * Residual sign flips per second, over the one-second window.
   *
   * Screen channels only; zero elsewhere. This is what separates "drifting by
   * half a pixel" from "alternating half a pixel every other frame", which RMS
   * scores identically and the eye does not.
   */
  reversalsPerSecond: number;
}

export interface StabilityReport {
  state: StabilityState;
  /** Seconds of samples behind the figures. */
  elapsed: number;
  /** Share of the last second the player was driving the view, 0..1. */
  playerLookShare: number;

  // ── Screen space: what the eye actually sees ──
  /** Projected flight path marker, px. */
  fpm: ChannelReport;
  /** Projected aircraft centre, px. */
  aircraft: ChannelReport;
  /** Projected camera boresight against the airframe's nose, px. */
  boresight: ChannelReport;
  /** The HUD's displayed marker, when it differs from the raw projection. */
  displayedFpm: ChannelReport;

  // ── Camera, world space ──
  /** Camera angular speed, deg/s. */
  angular: ChannelReport;
  angularAcceleration: ChannelReport;
  angularJerk: ChannelReport;
  /** Camera position relative to the aircraft, m. */
  relativePosition: ChannelReport;
  relativeAcceleration: ChannelReport;
  /** Field of view, degrees. */
  fov: ChannelReport;

  // ── Physics, for attribution ──
  /** Rotation rate of the velocity vector, deg/s. */
  velocityDirection: ChannelReport;
  /** Airframe angular speed, deg/s. */
  orientation: ChannelReport;

  /** Live values, for the graph. */
  live: {
    cameraYawRate: number;
    cameraPitchRate: number;
    cameraRollRate: number;
    aircraftScreenX: number;
    aircraftScreenY: number;
    fpmScreenX: number;
    fpmScreenY: number;
    cameraDistance: number;
  };
}

function emptyChannelReport(): ChannelReport {
  return { oneSecond: emptyStats(), threeSecond: emptyStats(), reversalsPerSecond: 0 };
}

export function createStabilityReport(): StabilityReport {
  return {
    state: "STABLE",
    elapsed: 0,
    playerLookShare: 0,
    fpm: emptyChannelReport(),
    aircraft: emptyChannelReport(),
    boresight: emptyChannelReport(),
    displayedFpm: emptyChannelReport(),
    angular: emptyChannelReport(),
    angularAcceleration: emptyChannelReport(),
    angularJerk: emptyChannelReport(),
    relativePosition: emptyChannelReport(),
    relativeAcceleration: emptyChannelReport(),
    fov: emptyChannelReport(),
    velocityDirection: emptyChannelReport(),
    orientation: emptyChannelReport(),
    live: {
      cameraYawRate: 0,
      cameraPitchRate: 0,
      cameraRollRate: 0,
      aircraftScreenX: 0,
      aircraftScreenY: 0,
      fpmScreenX: 0,
      fpmScreenY: 0,
      cameraDistance: 0
    }
  };
}

const RAD_TO_DEG = 180 / Math.PI;

export class CameraStabilityMonitor {
  /** Crossover between "the shot is being composed" and "the shot is buzzing". */
  trendCutoffHz = DEFAULT_TREND_CUTOFF_HZ;

  private elapsed = 0;

  private readonly fpm = new ScreenChannel();
  private readonly aircraft = new ScreenChannel();
  private readonly boresight = new ScreenChannel();
  private readonly displayedFpm = new ScreenChannel();

  private readonly angular = new ScalarChannel();
  private readonly angularAcceleration = new ScalarChannel();
  private readonly angularJerk = new ScalarChannel();
  private readonly relativeX = new ScalarChannel();
  private readonly relativeY = new ScalarChannel();
  private readonly relativeZ = new ScalarChannel();
  private readonly relativeAcceleration = new ScalarChannel();
  private readonly fov = new ScalarChannel();
  private readonly velocityDirection = new ScalarChannel();
  private readonly orientation = new ScalarChannel();

  private readonly lookWindow = new RollingWindow();

  private readonly previousCameraQuaternion = new THREE.Quaternion();
  private readonly previousAircraftQuaternion = new THREE.Quaternion();
  private readonly previousVelocityDirection = new THREE.Vector3();
  private readonly relativeOffset = new THREE.Vector3();
  private readonly previousRelativeOffset = new THREE.Vector3();
  private readonly relativeVelocity = new THREE.Vector3();
  private readonly previousRelativeVelocity = new THREE.Vector3();
  private readonly scratchDirection = new THREE.Vector3();
  private readonly scratchNose = new THREE.Vector3();
  private readonly scratchDelta = new THREE.Quaternion();
  private readonly scratchEuler = new THREE.Euler(0, 0, 0, "YXZ");
  private previousAngularRate = 0;
  private previousAngularAcceleration = 0;
  private seeded = false;

  private readonly fpmPoint: ScreenPoint = { x: 0, y: 0, visible: false, angle: 0 };
  private readonly aircraftPoint: ScreenPoint = { x: 0, y: 0, visible: false, angle: 0 };
  private readonly borePoint: ScreenPoint = { x: 0, y: 0, visible: false, angle: 0 };

  private readonly report = createStabilityReport();

  /** Live camera rates, degrees per second, in the camera's own frame. */
  private yawRate = 0;
  private pitchRate = 0;
  private rollRate = 0;
  private distance = 0;

  reset(): void {
    this.elapsed = 0;
    this.seeded = false;
    this.previousAngularRate = 0;
    this.previousAngularAcceleration = 0;
    for (const channel of [this.fpm, this.aircraft, this.boresight, this.displayedFpm]) {
      channel.reset();
    }
    for (const channel of [
      this.angular,
      this.angularAcceleration,
      this.angularJerk,
      this.relativeX,
      this.relativeY,
      this.relativeZ,
      this.relativeAcceleration,
      this.fov,
      this.velocityDirection,
      this.orientation
    ]) {
      channel.reset();
    }
    this.lookWindow.clear();
  }

  /** Record one rendered frame. Allocation-free. */
  sample(dt: number, input: StabilitySampleInput): void {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    const {
      camera,
      aircraftPosition,
      aircraftQuaternion,
      aircraftVelocity,
      viewportWidth,
      viewportHeight,
      playerLookActive = false
    } = input;
    if (!Number.isFinite(aircraftPosition.lengthSq())) return;

    this.elapsed += dt;
    const now = this.elapsed;
    const cutoff = this.trendCutoffHz;

    // Half-extents, because NDC runs −1..1 across the full viewport.
    const halfWidth = viewportWidth * 0.5;
    const halfHeight = viewportHeight * 0.5;

    camera.updateMatrixWorld();

    // ── Screen space ────────────────────────────────────────────────────────
    projectDirection(aircraftVelocity, camera, this.fpmPoint);
    projectPoint(aircraftPosition, camera, this.aircraftPoint);
    this.scratchNose.set(0, 0, 1).applyQuaternion(aircraftQuaternion);
    projectDirection(this.scratchNose, camera, this.borePoint);

    this.fpm.step(
      this.fpmPoint.x * halfWidth,
      -this.fpmPoint.y * halfHeight,
      this.fpmPoint.visible,
      dt,
      now,
      cutoff
    );
    this.aircraft.step(
      this.aircraftPoint.x * halfWidth,
      -this.aircraftPoint.y * halfHeight,
      this.aircraftPoint.visible,
      dt,
      now,
      cutoff
    );
    this.boresight.step(
      this.borePoint.x * halfWidth,
      -this.borePoint.y * halfHeight,
      this.borePoint.visible,
      dt,
      now,
      cutoff
    );
    if (input.displayedFpm) {
      this.displayedFpm.step(
        input.displayedFpm.x * halfWidth,
        -input.displayedFpm.y * halfHeight,
        input.displayedFpm.visible,
        dt,
        now,
        cutoff
      );
    }

    // ── Camera, world space ─────────────────────────────────────────────────
    this.relativeOffset.subVectors(camera.position, aircraftPosition);
    this.distance = this.relativeOffset.length();

    if (this.seeded) {
      const travelled = this.previousCameraQuaternion.angleTo(camera.quaternion);
      const angularRate = (travelled / dt) * RAD_TO_DEG;
      const angularAcceleration = (angularRate - this.previousAngularRate) / dt;
      const angularJerk = (angularAcceleration - this.previousAngularAcceleration) / dt;
      this.angular.step(angularRate, dt, now, cutoff);
      this.angularAcceleration.step(angularAcceleration, dt, now, cutoff);
      this.angularJerk.step(angularJerk, dt, now, cutoff);
      this.previousAngularRate = angularRate;
      this.previousAngularAcceleration = angularAcceleration;

      // Split into the three axes a viewer names separately. Taken in the
      // camera's own frame, so "roll" is horizon tilt rather than a world axis.
      this.scratchDelta
        .copy(this.previousCameraQuaternion)
        .invert()
        .multiply(camera.quaternion);
      this.scratchEuler.setFromQuaternion(this.scratchDelta, "YXZ");
      this.yawRate = (this.scratchEuler.y / dt) * RAD_TO_DEG;
      this.pitchRate = (this.scratchEuler.x / dt) * RAD_TO_DEG;
      this.rollRate = (this.scratchEuler.z / dt) * RAD_TO_DEG;

      this.relativeVelocity
        .subVectors(this.relativeOffset, this.previousRelativeOffset)
        .divideScalar(dt);
      const relativeAcceleration = this.previousRelativeVelocity
        .sub(this.relativeVelocity)
        .length() / dt;
      this.relativeAcceleration.step(relativeAcceleration, dt, now, cutoff);
      this.previousRelativeVelocity.copy(this.relativeVelocity);

      const airframeTravel = this.previousAircraftQuaternion.angleTo(aircraftQuaternion);
      this.orientation.step((airframeTravel / dt) * RAD_TO_DEG, dt, now, cutoff);

      if (aircraftVelocity.lengthSq() > 1e-6 && this.previousVelocityDirection.lengthSq() > 1e-6) {
        this.scratchDirection.copy(aircraftVelocity).normalize();
        const swing = Math.acos(
          THREE.MathUtils.clamp(this.scratchDirection.dot(this.previousVelocityDirection), -1, 1)
        );
        this.velocityDirection.step((swing / dt) * RAD_TO_DEG, dt, now, cutoff);
      }
    }

    this.relativeX.step(this.relativeOffset.x, dt, now, cutoff);
    this.relativeY.step(this.relativeOffset.y, dt, now, cutoff);
    this.relativeZ.step(this.relativeOffset.z, dt, now, cutoff);
    this.fov.step(camera.fov, dt, now, cutoff);
    this.lookWindow.push(playerLookActive ? 1 : 0, now);

    this.previousCameraQuaternion.copy(camera.quaternion);
    this.previousAircraftQuaternion.copy(aircraftQuaternion);
    if (aircraftVelocity.lengthSq() > 1e-6) {
      this.previousVelocityDirection.copy(aircraftVelocity).normalize();
    }
    this.previousRelativeOffset.copy(this.relativeOffset);
    this.seeded = true;
  }

  /**
   * The current reading.
   *
   * Returns the monitor's own object, refreshed in place — the caller must not
   * retain it across frames expecting a snapshot.
   */
  get summary(): StabilityReport {
    const report = this.report;
    const now = this.elapsed;
    report.elapsed = now;

    const fill = (channel: ScreenChannel | ScalarChannel, out: ChannelReport): void => {
      channel.stats(now, 1, out.oneSecond);
      channel.stats(now, HISTORY_SECONDS, out.threeSecond);
    };

    fill(this.fpm, report.fpm);
    fill(this.aircraft, report.aircraft);
    fill(this.boresight, report.boresight);
    fill(this.displayedFpm, report.displayedFpm);
    report.fpm.reversalsPerSecond = this.fpm.reversalRate(now, 1);
    report.aircraft.reversalsPerSecond = this.aircraft.reversalRate(now, 1);
    report.boresight.reversalsPerSecond = this.boresight.reversalRate(now, 1);
    report.displayedFpm.reversalsPerSecond = this.displayedFpm.reversalRate(now, 1);
    fill(this.angular, report.angular);
    fill(this.angularAcceleration, report.angularAcceleration);
    fill(this.angularJerk, report.angularJerk);
    fill(this.relativeAcceleration, report.relativeAcceleration);
    fill(this.fov, report.fov);
    fill(this.velocityDirection, report.velocityDirection);
    fill(this.orientation, report.orientation);

    // Relative position is three channels the viewer experiences as one
    // displacement, so they combine in quadrature rather than being reported
    // as an axis each.
    const x1 = this.relativeX.stats(now, 1);
    const y1 = this.relativeY.stats(now, 1);
    const z1 = this.relativeZ.stats(now, 1);
    report.relativePosition.oneSecond.rms = Math.hypot(x1.rms, y1.rms, z1.rms);
    report.relativePosition.oneSecond.peak = Math.hypot(x1.peak, y1.peak, z1.peak);
    report.relativePosition.oneSecond.p95 = Math.hypot(x1.p95, y1.p95, z1.p95);
    report.relativePosition.oneSecond.samples = x1.samples;
    const x3 = this.relativeX.stats(now, HISTORY_SECONDS);
    const y3 = this.relativeY.stats(now, HISTORY_SECONDS);
    const z3 = this.relativeZ.stats(now, HISTORY_SECONDS);
    report.relativePosition.threeSecond.rms = Math.hypot(x3.rms, y3.rms, z3.rms);
    report.relativePosition.threeSecond.peak = Math.hypot(x3.peak, y3.peak, z3.peak);
    report.relativePosition.threeSecond.p95 = Math.hypot(x3.p95, y3.p95, z3.p95);
    report.relativePosition.threeSecond.samples = x3.samples;

    const look = this.lookWindow.stats(now, 1);
    report.playerLookShare = look.samples > 0 ? look.rms : 0;

    report.live.cameraYawRate = this.yawRate;
    report.live.cameraPitchRate = this.pitchRate;
    report.live.cameraRollRate = this.rollRate;
    report.live.aircraftScreenX = this.aircraft.x;
    report.live.aircraftScreenY = this.aircraft.y;
    report.live.fpmScreenX = this.fpm.x;
    report.live.fpmScreenY = this.fpm.y;
    report.live.cameraDistance = this.distance;

    report.state = this.classify(report);
    return report;
  }

  /**
   * STABLE / MOVING / JITTERING, from the pixels.
   *
   * Jitter is judged first and independently of how fast the shot is moving,
   * because a camera that vibrates *while* sweeping through a turn is still
   * broken — and that is precisely the case a "is it moving?" test would
   * excuse. Player look is not a verdict: the hand is allowed to move the view,
   * so a frame it is driving reads as MOVING at worst.
   */
  private classify(report: StabilityReport): StabilityState {
    const worstJitter = Math.max(
      report.fpm.oneSecond.rms,
      report.aircraft.oneSecond.rms
    );
    if (report.fpm.oneSecond.samples < 8) return "STABLE";
    if (worstJitter >= JITTER_RMS_PX && report.playerLookShare < 0.5) return "JITTERING";
    const trendSpeed = Math.max(this.aircraft.trendSpeed, this.fpm.trendSpeed);
    if (trendSpeed >= MOVING_TREND_PX_PER_S || worstJitter >= STABLE_RMS_PX) return "MOVING";
    return "STABLE";
  }
}
