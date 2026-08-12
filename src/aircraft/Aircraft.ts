import * as THREE from "three";
import type { AircraftSpec } from "./AircraftData";
import { createAircraftVisual } from "./AircraftVisuals";
import { airframeFor } from "./AeroModel";
import { gearLayoutFor, gearRestHeight, setGearLayout } from "./GearGeometry";
import { loadAircraftModel, type RiggedAircraftModel } from "./AircraftModel";
import { ExhaustSystem } from "../effects/ExhaustSystem";
import type { QualityPreset } from "../game/store";
import {
  BODY_FORWARD,
  BODY_RIGHT,
  BODY_UP,
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "./FlightDynamics";
import type { AeroEnvironmentSample } from "./AeroEnvironmentSample";

/**
 * A flyable aircraft: its visual, its flight state, and the dynamics that move
 * it. Attitude is a quaternion internally; the Euler-ish accessors below exist
 * only so the HUD can display familiar numbers.
 */
export class Aircraft {
  /**
   * The aircraft's body frame, always at unit scale and in metres.
   *
   * The visible mesh lives in a child that carries whatever authoring scale it
   * needs. Keeping that scale off the root is what lets the exhaust hardpoints
   * — and anything else measured in real metres — be attached directly without
   * every consumer having to divide by an authoring multiplier first.
   */
  readonly group = new THREE.Group();
  readonly dynamics = new FlightDynamics();
  /** Nozzles, plume, shock cells, heat haze and soot. */
  readonly exhaust: ExhaustSystem;
  spec: AircraftSpec;
  state: FlightState;

  /** Holds the drawn aeroplane, at whatever scale the asset was authored in. */
  private readonly visual = new THREE.Group();

  private readonly forward = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  /** Smoothed control-surface deflection, purely for the visual. */
  private surfaceDeflection = new THREE.Vector3();

  /** The rigged glTF, once it has finished loading. */
  private model: RiggedAircraftModel | null = null;
  /** Guards against a slow load landing after the player has swapped aircraft. */
  private modelGeneration = 0;
  /** Current detailed-model load; launch readiness waits for this exact swap. */
  private modelLoading: Promise<void> = Promise.resolve();

  constructor(
    spec: AircraftSpec,
    spawn: THREE.Vector3,
    heading = Math.PI,
    quality: QualityPreset = "high"
  ) {
    this.spec = spec;
    this.group.add(this.visual);
    this.adoptVisual(createAircraftVisual(spec));
    this.exhaust = new ExhaustSystem(spec, quality);
    this.group.add(this.exhaust.group);
    this.state = createFlightState(spec, spawn, heading);
    this.syncVisual(0);
    this.modelLoading = this.loadModel(spec);
  }

  /**
   * Move a freshly built visual into the body frame.
   *
   * The source group carries the scale that fits the mesh to the airframe, so
   * that scale moves onto the visual child and the root stays at 1.
   */
  private adoptVisual(source: THREE.Group): void {
    this.visual.clear();
    for (const child of [...source.children]) this.visual.add(child);
    this.visual.scale.copy(source.scale);
    this.visual.position.set(0, 0, 0);
    this.visual.quaternion.identity();
  }

  /**
   * Swap the procedural mesh for a rigged glTF, if the spec names one.
   *
   * Deliberately asynchronous and non-blocking: the procedural aircraft is
   * built and flying immediately, and the detailed model replaces it whenever it
   * arrives. The F-22 asset is 63 MB, so blocking on it would mean staring at a
   * loading screen before the game would start at all — and if it fails, the
   * player gets the procedural aeroplane rather than nothing.
   */
  private async loadModel(spec: AircraftSpec): Promise<void> {
    if (!spec.model) return;
    const generation = ++this.modelGeneration;
    try {
      const model = await loadAircraftModel(spec.model, airframeFor(spec).span);
      if (generation !== this.modelGeneration) {
        model.dispose();
        return;
      }
      this.visual.clear();
      this.visual.scale.setScalar(1);
      this.visual.add(model.group);
      this.model?.dispose();
      this.model = model;
      // Rest the physics on the undercarriage that is actually drawn.
      const airframe = airframeFor(spec);
      const previousRestHeight = gearRestHeight(
        gearLayoutFor(airframe),
        this.state.orientation
      );
      setGearLayout(airframe, model.gearLayout);
      // The detailed model arrives asynchronously. If the aircraft is still
      // parked, preserve the existing wheel contact plane while swapping from
      // the proportional fallback gear to the measured rig. Without this the
      // fuselage origin keeps the old height and the new wheels either hover or
      // sink until the suspension gets another active simulation frame.
      if (this.state.landed && this.state.gearDown && this.state.velocity.lengthSq() < 1) {
        const measuredRestHeight = gearRestHeight(model.gearLayout, this.state.orientation);
        this.state.position.y += measuredRestHeight - previousRestHeight;
      }
      this.dynamics.reset();
      this.syncVisual(0);
    } catch (error) {
      console.warn(`Falling back to the procedural model for ${spec.id}:`, error);
    }
  }

  /**
   * The aircraft's wingspan in metres — the natural unit for framing it.
   *
   * The camera used to size every offset off `spec.scale`, which is an
   * authoring multiplier rather than a length, so its distances only made sense
   * while the model was built in those same units. Framing against a real
   * dimension keeps the aeroplane the same size on screen whatever it is.
   */
  get visualSpan(): number {
    return airframeFor(this.spec).span;
  }

  /** Resolves only after the detailed model has replaced the procedural shell. */
  get visualReady(): Promise<void> {
    return this.modelLoading;
  }

  /** Swap to a different aircraft, keeping the current position and attitude. */
  setSpec(spec: AircraftSpec): void {
    this.spec = spec;
    this.model?.dispose();
    this.model = null;
    // Bump the generation so an in-flight load for the previous aircraft is
    // discarded rather than replacing the one the player just chose.
    this.modelGeneration += 1;
    this.adoptVisual(createAircraftVisual(spec));
    this.exhaust.setSpec(spec);
    this.state.fuel = spec.fuel;
    this.dynamics.reset();
    this.syncVisual(0);
    this.modelLoading = this.loadModel(spec);
  }

  /** Put the aircraft back on the ground at `spawn`. */
  respawn(spawn: THREE.Vector3, heading = Math.PI): void {
    this.state = createFlightState(this.spec, spawn, heading);
    this.dynamics.reset();
    this.exhaust.reset();
    // Refresh the cached body axes now: the camera snaps to the new attitude
    // before the first update() would otherwise have recomputed them.
    this.updateAxes();
    this.syncVisual(0);
  }

  update(
    input: FlightInput,
    config: FlightConfig,
    wind: THREE.Vector3,
    groundHeight: number,
    dt: number,
    geodeticAltitudeMSL?: number,
    environment?: AeroEnvironmentSample
  ): void {
    this.dynamics.update(
      this.state,
      this.spec,
      input,
      config,
      wind,
      groundHeight,
      dt,
      geodeticAltitudeMSL,
      environment
    );
    this.updateAxes();
    this.syncVisual(dt, input);
  }

  /**
   * Move the complete aircraft into a new render-local tangent frame at once.
   *
   * A floating-origin change happens after the normal physics/visual sync for
   * the frame. Updating only `state` therefore left the mesh and cached body
   * axes in the old frame until the next simulation step — a one-frame,
   * kilometre-scale separation that read as a camera/aircraft snap. Keep the
   * physical vectors, cached axes and visible transform atomic here.
   */
  rebaseFrame(position: THREE.Vector3, rotation: THREE.Quaternion): void {
    this.state.position.copy(position);
    this.state.velocity.applyQuaternion(rotation);
    // Angular velocity is stored in aircraft body axes, so it is invariant
    // under a change of the world/render tangent frame.
    this.state.orientation.premultiply(rotation).normalize();
    this.updateAxes();
    this.syncVisual(0);
  }

  private updateAxes(): void {
    this.forward.copy(BODY_FORWARD).applyQuaternion(this.state.orientation);
    this.up.copy(BODY_UP).applyQuaternion(this.state.orientation);
    this.right.copy(BODY_RIGHT).applyQuaternion(this.state.orientation);
  }

  get position(): THREE.Vector3 {
    return this.state.position;
  }

  get orientation(): THREE.Quaternion {
    return this.state.orientation;
  }

  /** World-space nose direction. */
  get forwardVector(): THREE.Vector3 {
    return this.forward;
  }

  /** World-space wing-up direction. */
  get upVector(): THREE.Vector3 {
    return this.up;
  }

  get rightVector(): THREE.Vector3 {
    return this.right;
  }

  get speed(): number {
    return this.state.airspeed;
  }

  get throttle(): number {
    return this.state.throttle;
  }

  get fuel(): number {
    return this.state.fuel;
  }

  get landed(): boolean {
    return this.state.landed;
  }

  get boost(): boolean {
    return this.state.boost;
  }

  get gearDown(): boolean {
    return this.state.gearDown;
  }

  set gearDown(value: boolean) {
    this.state.gearDown = value;
  }

  /** Pose a deterministic engine state for dev-only visual captures. */
  previewAfterburner(level = 1): void {
    this.state.throttle = 1;
    this.state.pilotThrottle = 1;
    this.state.boost = level > 0;
    this.state.afterburnerLevel = THREE.MathUtils.clamp(level, 0, 1);
    this.syncVisual(0);
  }

  /** Compass heading in radians, 0 = north. */
  get heading(): number {
    // X is west, so the east component is −x. See `enuToRenderLocal`.
    return Math.atan2(-this.forward.x, this.forward.z);
  }

  /** Nose elevation above the horizon, radians. */
  get pitch(): number {
    return Math.asin(THREE.MathUtils.clamp(this.forward.y, -1, 1));
  }

  /** Bank angle, radians. */
  get roll(): number {
    return Math.atan2(-this.right.y, this.up.y);
  }

  private syncVisual(dt: number, input?: FlightInput): void {
    this.group.position.copy(this.state.position);
    this.group.quaternion.copy(this.state.orientation);

    if (!input || dt <= 0) return;

    // Animate control surfaces toward the stick position.
    const blend = 1 - Math.exp(-9 * dt);
    this.surfaceDeflection.x = THREE.MathUtils.lerp(this.surfaceDeflection.x, input.pitch, blend);
    this.surfaceDeflection.y = THREE.MathUtils.lerp(this.surfaceDeflection.y, input.yaw, blend);
    this.surfaceDeflection.z = THREE.MathUtils.lerp(this.surfaceDeflection.z, input.roll, blend);

    // A rigged glTF owns its own surfaces, undercarriage and hinge geometry.
    if (this.model) {
      this.model.setControls(
        this.surfaceDeflection.x,
        this.surfaceDeflection.z,
        this.surfaceDeflection.y
      );
      this.model.setGear(this.state.gearDown ? 1 : 0);
      this.model.update(dt);
      return;
    }

    this.setSurface("elevatorL", -this.surfaceDeflection.x * 0.5);
    this.setSurface("elevatorR", -this.surfaceDeflection.x * 0.5);
    // "L"/"R" name the mesh's sides, and the mesh's +X side is now the *left*
    // wing — see BODY_RIGHT. Swapped, so a right roll still drops the right one.
    this.setSurface("aileronL", -this.surfaceDeflection.z * 0.45);
    this.setSurface("aileronR", this.surfaceDeflection.z * 0.45);
    this.setRudder("rudder", this.surfaceDeflection.y * 0.4);

    // Gear retracts into the fuselage rather than just vanishing.
    const gear = this.visual.getObjectByName("gear");
    if (gear) gear.visible = this.state.gearDown;
  }

  private setSurface(name: string, angle: number): void {
    const surface = this.visual.getObjectByName(name);
    if (surface) surface.rotation.x = angle;
  }

  private setRudder(name: string, angle: number): void {
    const surface = this.visual.getObjectByName(name);
    if (surface) surface.rotation.y = angle;
  }
}
