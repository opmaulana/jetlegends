import * as THREE from "three";
import type { AircraftSpec } from "./AircraftData";
import { createAircraftVisual } from "./AircraftVisuals";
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

/**
 * A flyable aircraft: its visual, its flight state, and the dynamics that move
 * it. Attitude is a quaternion internally; the Euler-ish accessors below exist
 * only so the HUD can display familiar numbers.
 */
export class Aircraft {
  readonly group: THREE.Group;
  readonly dynamics = new FlightDynamics();
  spec: AircraftSpec;
  state: FlightState;

  private readonly forward = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  /** Smoothed control-surface deflection, purely for the visual. */
  private surfaceDeflection = new THREE.Vector3();

  constructor(spec: AircraftSpec, spawn: THREE.Vector3, heading = Math.PI) {
    this.spec = spec;
    this.group = createAircraftVisual(spec);
    this.state = createFlightState(spec, spawn, heading);
    this.syncVisual(0);
  }

  /** Swap to a different aircraft, keeping the current position and attitude. */
  setSpec(spec: AircraftSpec): void {
    this.spec = spec;
    this.group.clear();
    const fresh = createAircraftVisual(spec);
    for (const child of [...fresh.children]) this.group.add(child);
    this.group.scale.copy(fresh.scale);
    this.state.fuel = spec.fuel;
    this.dynamics.reset();
    this.syncVisual(0);
  }

  /** Put the aircraft back on the ground at `spawn`. */
  respawn(spawn: THREE.Vector3, heading = Math.PI): void {
    this.state = createFlightState(this.spec, spawn, heading);
    this.dynamics.reset();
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
    geodeticAltitudeMSL?: number
  ): void {
    this.dynamics.update(this.state, this.spec, input, config, wind, groundHeight, dt, geodeticAltitudeMSL);
    this.updateAxes();
    this.syncVisual(dt, input);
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

  /** Compass heading in radians, 0 = north. */
  get heading(): number {
    return Math.atan2(this.forward.x, this.forward.z);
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

    // The exhaust plume tracks the burner's spool state, so lighting reheat
    // visibly grows the flame over the same second the thrust builds.
    const reheat = this.state.afterburnerLevel;
    const dryHeat = Math.max(0, this.state.throttle - 0.55) / 0.45;
    const plume = Math.max(dryHeat * 0.45, reheat);
    for (const name of ["afterburner", "afterburnerL", "afterburnerR"]) {
      const flame = this.group.getObjectByName(name);
      if (!flame) continue;
      flame.visible = plume > 0.02;
      // Flicker so the flame never looks like a static cone.
      const flicker = 0.88 + Math.sin(performance.now() * 0.05 + flame.position.x) * 0.12;
      flame.scale.set(
        (0.45 + plume * 0.85) * flicker,
        (0.45 + plume * 0.85) * flicker,
        // Reheat stretches the plume far more than it widens it.
        (0.3 + plume * 2.4) * flicker
      );
      const material = (flame as THREE.Mesh).material as THREE.MeshBasicMaterial;
      if (material?.color) {
        // Pale blue at military power, hot white-orange in full reheat.
        material.color.setRGB(0.55 + reheat * 0.45, 0.72 + reheat * 0.2, 1 - reheat * 0.35);
        material.opacity = 0.35 + plume * 0.5;
      }
    }

    if (!input || dt <= 0) return;

    // Animate control surfaces toward the stick position.
    const blend = 1 - Math.exp(-9 * dt);
    this.surfaceDeflection.x = THREE.MathUtils.lerp(this.surfaceDeflection.x, input.pitch, blend);
    this.surfaceDeflection.y = THREE.MathUtils.lerp(this.surfaceDeflection.y, input.yaw, blend);
    this.surfaceDeflection.z = THREE.MathUtils.lerp(this.surfaceDeflection.z, input.roll, blend);

    this.setSurface("elevatorL", -this.surfaceDeflection.x * 0.5);
    this.setSurface("elevatorR", -this.surfaceDeflection.x * 0.5);
    this.setSurface("aileronL", this.surfaceDeflection.z * 0.45);
    this.setSurface("aileronR", -this.surfaceDeflection.z * 0.45);
    this.setRudder("rudder", this.surfaceDeflection.y * 0.4);

    // Gear retracts into the fuselage rather than just vanishing.
    const gear = this.group.getObjectByName("gear");
    if (gear) gear.visible = this.state.gearDown;
  }

  private setSurface(name: string, angle: number): void {
    const surface = this.group.getObjectByName(name);
    if (surface) surface.rotation.x = angle;
  }

  private setRudder(name: string, angle: number): void {
    const surface = this.group.getObjectByName(name);
    if (surface) surface.rotation.y = angle;
  }
}
