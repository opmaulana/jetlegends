import * as THREE from "three";
import type { Aircraft } from "../aircraft/Aircraft";
import { rebaseRenderPosition } from "./FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";

/** Never let the camera get closer than this to the ground. */
const GROUND_CLEARANCE = 4;

export type CameraMode = "Chase" | "Cinematic" | "Cockpit" | "Orbit";

const MODES: CameraMode[] = ["Chase", "Cinematic", "Cockpit", "Orbit"];

/**
 * Rotation that turns the aircraft's frame (nose down +Z) into a camera frame
 * (looking down -Z). Needed for any view rigidly attached to the airframe.
 */
const NOSE_TO_CAMERA = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);

/**
 * Follows the aircraft with a soft, cinematic hand.
 *
 * Chase and Cinematic deliberately lag: the camera eases toward its ideal spot
 * rather than being welded there, so hard maneuvers swing the framing around
 * and the aircraft moves within the frame instead of being nailed to the
 * centre. That lag is most of what makes flight footage feel good.
 */
export class CameraController {
  private modeIndex = 0;
  private orbitAngle = 0;
  private shake = 0;

  private readonly desiredPosition = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();
  private readonly smoothedLook = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  private readonly targetQuaternion = new THREE.Quaternion();
  private readonly tmp = new THREE.Vector3();

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  get mode(): CameraMode {
    return MODES[this.modeIndex];
  }

  cycle(): CameraMode {
    this.modeIndex = (this.modeIndex + 1) % MODES.length;
    return this.mode;
  }

  /** Add a camera shake impulse (0..1), used for buffet and hard landings. */
  addShake(amount: number): void {
    this.shake = Math.min(1, this.shake + amount);
  }

  /**
   * Place the camera at its ideal spot immediately, with no easing. Called when
   * the aircraft teleports — otherwise the camera spends the first seconds
   * flying in from wherever it happened to be, with the aircraft sliding across
   * frame or off it entirely.
   */
  snapTo(aircraft: Aircraft): void {
    const scale = aircraft.spec.scale;
    this.camera.position
      .copy(aircraft.position)
      .addScaledVector(aircraft.forwardVector, -130 * scale);
    this.camera.position.y += 34 * scale;
    this.smoothedLook.copy(aircraft.position);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.smoothedLook);
  }

  /**
   * Move the controller's hidden smoothing state into a new floating-origin
   * frame. Rebasing only the visible camera leaves `smoothedLook` and
   * `desiredPosition` kilometres away in the old frame; the next update then
   * eases toward those stale points and produces the periodic position jump the
   * player sees during long flights.
   */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    rebaseRenderPosition(this.desiredPosition, oldOrigin, newOrigin, this.desiredPosition);
    rebaseRenderPosition(this.lookTarget, oldOrigin, newOrigin, this.lookTarget);
    rebaseRenderPosition(this.smoothedLook, oldOrigin, newOrigin, this.smoothedLook);
  }

  update(aircraft: Aircraft, dt: number, groundElevation = 0): void {
    this.shake = Math.max(0, this.shake - dt * 1.6);

    const position = aircraft.position;
    const forward = aircraft.forwardVector;
    const up = aircraft.upVector;

    // Field of view stretches with speed — a cheap, very effective sense of pace.
    const speedFactor = THREE.MathUtils.clamp(aircraft.speed / 320, 0, 1.4);
    const targetFov = this.mode === "Cockpit" ? 74 : 68 + speedFactor * 14;
    this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, targetFov, 1 - Math.exp(-3 * dt));
    this.camera.updateProjectionMatrix();

    if (this.mode === "Cockpit") {
      this.updateCockpit(aircraft, dt);
    } else if (this.mode === "Orbit") {
      this.updateOrbit(aircraft, dt);
    } else {
      this.updateChase(aircraft, dt, this.mode === "Cinematic");
    }

    if (this.shake > 0.001) {
      const magnitude = this.shake * this.shake * 2.2;
      this.camera.position.x += (Math.random() - 0.5) * magnitude;
      this.camera.position.y += (Math.random() - 0.5) * magnitude;
      this.camera.position.z += (Math.random() - 0.5) * magnitude;
    }

    this.keepAboveGround(groundElevation);

    void position;
    void forward;
    void up;
  }

  /**
   * Push the camera up out of the terrain.
   *
   * A chase camera sits behind and below the aircraft's flight path, so on
   * takeoff, in a climb, or over rising ground it ends up *inside* the hill
   * behind you — and because terrain is single-sided you see straight through
   * the world from underneath. Clamping here is the cheapest reliable fix, and
   * it runs after shake so a jolt can't punch through either.
   */
  private keepAboveGround(groundElevation: number): void {
    // The cockpit view is welded to the airframe: if the aircraft is that low,
    // moving the camera would just decouple the view from the aeroplane.
    if (this.mode === "Cockpit") return;

    // groundElevation is a render-local Y — which, with a floating origin
    // anchored above sea level, is legitimately negative. Do NOT clamp it to 0,
    // or the camera gets pinned a kilometre above the aircraft.
    const floor = groundElevation + GROUND_CLEARANCE;
    if (this.camera.position.y < floor) this.camera.position.y = floor;
  }

  private updateChase(aircraft: Aircraft, dt: number, cinematic: boolean): void {
    const scale = aircraft.spec.scale;
    const distance = (cinematic ? 190 : 130) * scale;
    const height = (cinematic ? 42 : 34) * scale;
    const side = cinematic ? 62 * scale : 0;

    this.desiredPosition
      .copy(aircraft.position)
      .addScaledVector(aircraft.forwardVector, -distance)
      .addScaledVector(aircraft.rightVector, side);
    // Lift along world up, not the airframe's, so the camera doesn't roll with
    // the aircraft and make the horizon spin.
    this.desiredPosition.y += height;

    // Softer follow in cinematic; snappier in chase so it stays readable.
    const follow = 1 - Math.exp(-(cinematic ? 2.2 : 4.5) * dt);
    this.camera.position.lerp(this.desiredPosition, follow);
    this.camera.up.set(0, 1, 0);

    // Look slightly ahead of the aircraft so it sits low in frame with the
    // world it's flying into visible above it.
    this.lookTarget
      .copy(aircraft.position)
      .addScaledVector(aircraft.forwardVector, 60 * scale);
    this.lookTarget.y += 8 * scale;

    const lookFollow = 1 - Math.exp(-(cinematic ? 3 : 6) * dt);
    this.smoothedLook.lerp(this.lookTarget, lookFollow);
    this.camera.lookAt(this.smoothedLook);
  }

  private updateCockpit(aircraft: Aircraft, dt: number): void {
    const scale = aircraft.spec.scale;
    // Sit in the pilot's seat: slightly up and forward of the aircraft origin.
    this.offset.set(0, 4.2 * scale, 9 * scale).applyQuaternion(aircraft.orientation);
    this.camera.position.copy(aircraft.position).add(this.offset);

    // Rigidly attached: the horizon rolls with the aircraft, as it should.
    this.targetQuaternion.copy(aircraft.orientation).multiply(NOSE_TO_CAMERA);
    this.camera.quaternion.slerp(this.targetQuaternion, 1 - Math.exp(-18 * dt));
  }

  private updateOrbit(aircraft: Aircraft, dt: number): void {
    const scale = aircraft.spec.scale;
    this.orbitAngle += dt * 0.28;
    this.tmp.set(
      Math.sin(this.orbitAngle) * 170 * scale,
      52 * scale,
      Math.cos(this.orbitAngle) * 170 * scale
    );
    this.desiredPosition.copy(aircraft.position).add(this.tmp);
    this.camera.position.lerp(this.desiredPosition, 1 - Math.exp(-5 * dt));
    this.camera.up.set(0, 1, 0);
    this.smoothedLook.lerp(aircraft.position, 1 - Math.exp(-7 * dt));
    this.camera.lookAt(this.smoothedLook);
  }
}
