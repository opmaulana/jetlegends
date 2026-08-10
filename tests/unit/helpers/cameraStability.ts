import * as THREE from "three";
import type { Aircraft } from "../../../src/aircraft/Aircraft";
import { CameraController, type CameraMode } from "../../../src/game/CameraController";
import { ManeuverCameraDirector } from "../../../src/game/ManeuverCameraDirector";
import { ManeuverObserver } from "../../../src/aircraft/ManeuverState";
import {
  CameraStabilityMonitor,
  type StabilityReport
} from "../../../src/game/CameraStabilityMonitor";
import { createScreenPoint, projectDirection } from "../../../src/game/ScreenProjection";
import { HUD_UPDATE_INTERVAL } from "../../../src/utils/constants";
import {
  FlightDynamics,
  assisted,
  neutral,
  spec,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "./flight";

/**
 * A headless replica of one rendered frame of `Game.update`.
 *
 * The whole point of this exercise is attribution — physics, camera, or HUD
 * projection — and attribution is impossible if the rig is an approximation of
 * the game. So every layer here is the *real* class in the real order:
 *
 * ```
 *   FlightDynamics ──► ManeuverObserver ──► ManeuverCameraDirector
 *                                                    │
 *                                          CameraController
 *                                                    │
 *                                     ScreenProjection ──► HUD publish
 *                                                    │
 *                                        CameraStabilityMonitor
 * ```
 *
 * Nothing is stubbed except the aeroplane's *visual* — `Aircraft` loads glTF and
 * builds particle systems, neither of which has an opinion about where the
 * camera goes. Its position, orientation and flight state come from the same
 * `FlightDynamics` the game flies.
 *
 * The HUD publish is replicated exactly, including its interval, because that
 * interval turned out to be the thing under test.
 */

/** The subset of `Aircraft` the camera actually reads. */
function makeAircraft(state: FlightState): Aircraft {
  const stub = {
    visualSpan: 19.5,
    position: state.position,
    orientation: state.orientation,
    forwardVector: new THREE.Vector3(0, 0, 1),
    rightVector: new THREE.Vector3(1, 0, 0),
    upVector: new THREE.Vector3(0, 1, 0),
    state
  };
  return stub as unknown as Aircraft;
}

function syncVectors(aircraft: Aircraft, state: FlightState): void {
  aircraft.forwardVector.set(0, 0, 1).applyQuaternion(state.orientation);
  aircraft.rightVector.set(1, 0, 0).applyQuaternion(state.orientation);
  aircraft.upVector.set(0, 1, 0).applyQuaternion(state.orientation);
}

export interface RigOptions {
  fps?: number;
  /** 1920×1080 unless a test cares; every pixel figure scales with this. */
  viewportWidth?: number;
  viewportHeight?: number;
  mode?: CameraMode;
  config?: FlightConfig;
  groundElevation?: number;
  /**
   * Hold the aircraft perfectly still — the single most diagnostic scenario.
   *
   * Not "throttle at zero": the flight model is bypassed entirely and the state
   * is restored after each step, so position, orientation, velocity, g and
   * alpha are bit-identical every frame. Anything that then moves on screen is
   * the presentation layer, by construction.
   */
  frozen?: boolean;
  /**
   * Publish the marker at `HUD_UPDATE_INTERVAL` rather than every frame.
   *
   * The game no longer does this — `HudMarkerChannel` drives the flight path
   * marker imperatively on every rendered frame, and only the divergence
   * caption still rides the 12.5 Hz store publish. Kept, and defaulted off, so
   * the regression this removed stays measurable: a test can ask for the old
   * behaviour and watch the sample-and-hold reappear.
   */
  throttledHud?: boolean;
  /**
   * Fractional frame-time jitter, 0..1 — a real display, not a metronome.
   *
   * A fixed `dt` is the friendliest possible test and it hides a whole class of
   * fault: anything that samples on a wall-clock interval beats against the
   * frame time, and the beat only appears once the frames stop being evenly
   * spaced. Deterministic, so a failure is reproducible.
   */
  dtJitter?: number;
}

export interface FrameSample {
  time: number;
  cameraPosition: THREE.Vector3;
  cameraQuaternion: THREE.Quaternion;
  fov: number;
  /** Raw per-frame projection of the velocity vector, NDC. */
  rawFpm: { x: number; y: number; visible: boolean };
  /** What the HUD would be showing — sample-and-hold at the publish rate. */
  displayedFpm: { x: number; y: number; visible: boolean };
}

export class StabilityRig {
  readonly camera: THREE.PerspectiveCamera;
  readonly controller: CameraController;
  readonly monitor = new CameraStabilityMonitor();
  readonly aircraft: Aircraft;
  readonly dynamics = new FlightDynamics();
  readonly observer = new ManeuverObserver();
  readonly director = new ManeuverCameraDirector();
  readonly samples: FrameSample[] = [];

  readonly dt: number;
  private readonly options: Required<Omit<RigOptions, "config" | "mode">> & {
    config: FlightConfig;
    mode: CameraMode;
  };
  private readonly rawPoint = createScreenPoint();
  private readonly displayed = { x: 0, y: 0, visible: false };
  private readonly velocityDirection = new THREE.Vector3();
  private readonly frozenState: FlightState | null = null;
  private hudTimer = 0;
  private elapsed = 0;
  private frameIndex = 0;

  constructor(
    readonly state: FlightState,
    options: RigOptions = {}
  ) {
    const fps = options.fps ?? 60;
    this.options = {
      fps,
      viewportWidth: options.viewportWidth ?? 1920,
      viewportHeight: options.viewportHeight ?? 1080,
      mode: options.mode ?? "Chase",
      config: options.config ?? assisted,
      groundElevation: options.groundElevation ?? 0,
      frozen: options.frozen ?? false,
      throttledHud: options.throttledHud ?? false,
      dtJitter: options.dtJitter ?? 0
    };
    this.dt = 1 / fps;
    this.camera = new THREE.PerspectiveCamera(
      60,
      this.options.viewportWidth / this.options.viewportHeight,
      2,
      60_000
    );
    this.controller = new CameraController(this.camera);
    this.aircraft = makeAircraft(state);
    syncVectors(this.aircraft, state);
    for (let i = 0; i < 4 && this.controller.mode !== this.options.mode; i += 1) {
      this.controller.cycle();
    }
    this.controller.snapTo(this.aircraft);
    if (this.options.frozen) this.frozenState = cloneState(state);
  }

  /**
   * Deterministic frame-time jitter.
   *
   * A hashed counter rather than `Math.random`, so a run that fails can be
   * repeated exactly. Two out-of-phase sines give an irregular sequence that
   * does not repeat on any short period, which is what a real frame time looks
   * like — a single sine would beat cleanly against the publish interval and
   * flatter or damn the result depending on the phase it happened to pick.
   */
  private frameDelta(): number {
    const jitter = this.options.dtJitter;
    if (jitter <= 0) return this.dt;
    const n = this.frameIndex;
    const wobble = Math.sin(n * 1.7) * 0.6 + Math.sin(n * 0.37 + 1.1) * 0.4;
    return this.dt * (1 + jitter * wobble);
  }

  /** Advance one frame. `input` is the pilot's stick, not the camera's. */
  step(input: Partial<FlightInput> = {}, look?: { dx: number; dy: number }): void {
    const dt = this.frameDelta();
    this.frameIndex += 1;
    const merged = { ...neutral, ...input };

    if (this.frozenState) {
      restoreState(this.state, this.frozenState);
    } else {
      this.dynamics.update(
        this.state,
        spec,
        merged,
        this.options.config,
        ZERO_WIND,
        this.options.groundElevation,
        dt
      );
    }
    syncVectors(this.aircraft, this.state);

    if (look) this.controller.look(look.dx, look.dy);

    const snapshot = this.observer.update(
      this.state,
      spec,
      this.dynamics.telemetry,
      {
        command: { pitch: merged.pitch, roll: merged.roll, yaw: merged.yaw, turn: 0 },
        brakeHeld: merged.brake,
        directHeld: merged.directLaw,
        altitudeMSL: this.state.position.y,
        altitudeAGL: Math.max(0, this.state.position.y - this.options.groundElevation),
        source: "player",
        sessionActive: false,
        sessionId: 0
      },
      dt
    );

    this.director.update(snapshot, dt);
    this.controller.setManeuverBlend(this.dynamics.telemetry.directBlend);
    this.controller.setManeuverCamera(this.director.state);
    if (this.state.velocity.lengthSq() > 1) {
      this.controller.setVelocityDirection(this.velocityDirection.copy(this.state.velocity));
    }
    this.controller.update(this.aircraft, dt, this.options.groundElevation);

    this.elapsed += dt;

    // ── The marker publish, exactly as `Game.update` does it ───────────────
    // Every rendered frame by default, which is what `HudMarkerChannel` now
    // does; `throttledHud` reinstates the old wall-clock publish so the defect
    // it caused stays reproducible.
    projectDirection(this.state.velocity, this.camera, this.rawPoint);
    this.hudTimer += dt;
    if (!this.options.throttledHud || this.hudTimer >= HUD_UPDATE_INTERVAL) {
      this.hudTimer = 0;
      this.displayed.x = this.rawPoint.x;
      this.displayed.y = this.rawPoint.y;
      this.displayed.visible = this.rawPoint.visible;
    }

    this.monitor.sample(dt, {
      camera: this.camera,
      aircraftPosition: this.state.position,
      aircraftQuaternion: this.state.orientation,
      aircraftVelocity: this.state.velocity,
      viewportWidth: this.options.viewportWidth,
      viewportHeight: this.options.viewportHeight,
      playerLookActive: Boolean(look),
      displayedFpm: this.displayed
    });

    this.samples.push({
      time: this.elapsed,
      cameraPosition: this.camera.position.clone(),
      cameraQuaternion: this.camera.quaternion.clone(),
      fov: this.camera.fov,
      rawFpm: { x: this.rawPoint.x, y: this.rawPoint.y, visible: this.rawPoint.visible },
      displayedFpm: { ...this.displayed }
    });
  }

  /** Run for `seconds`, holding one input. */
  run(seconds: number, input: Partial<FlightInput> = {}): void {
    const steps = Math.round(seconds / this.dt);
    for (let i = 0; i < steps; i += 1) this.step(input);
  }

  /**
   * Let the shot converge, then start measuring from zero.
   *
   * Every scenario needs this. A camera that has just been snapped into place is
   * legitimately moving as its springs settle, and folding that into the figures
   * would measure the transient rather than the steady state — which is how a
   * perfectly good camera scores as unstable.
   */
  converge(seconds = 5, input: Partial<FlightInput> = {}): void {
    this.run(seconds, input);
    this.monitor.reset();
    this.samples.length = 0;
  }

  get report(): StabilityReport {
    return this.monitor.summary;
  }
}

const ZERO_WIND = new THREE.Vector3();

function cloneState(state: FlightState): FlightState {
  return {
    ...state,
    position: state.position.clone(),
    velocity: state.velocity.clone(),
    orientation: state.orientation.clone(),
    angularVelocity: state.angularVelocity?.clone?.() ?? new THREE.Vector3()
  } as FlightState;
}

function restoreState(state: FlightState, frozen: FlightState): void {
  state.position.copy(frozen.position);
  state.velocity.copy(frozen.velocity);
  state.orientation.copy(frozen.orientation);
  state.angularVelocity?.copy?.(frozen.angularVelocity);
  state.airspeed = frozen.airspeed;
  state.gForce = frozen.gForce;
  state.alpha = frozen.alpha;
  state.beta = frozen.beta;
  state.mach = frozen.mach;
  state.dynamicPressure = frozen.dynamicPressure;
  state.throttle = frozen.throttle;
  state.afterburnerLevel = frozen.afterburnerLevel;
  state.verticalSpeed = frozen.verticalSpeed;
  state.stalled = frozen.stalled;
}

/** Peak-to-peak spread of a series — the "is it moving at all" question. */
export function spread(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.max(...values) - Math.min(...values);
}
