import * as THREE from "three";

const EARTH_RADIUS_METRES = 6_378_137;
const MIN_FLIGHT_FAR = 30_000;
// High climbs used to hit a 3,000 km visual ceiling: HUD altitude continued to
// rise while the far horizon was clipped. Twelve thousand kilometres keeps the
// full Earth limb visible from orbital altitude without affecting near detail.
const MAX_FLIGHT_FAR = 12_000_000;

/** Far plane needed to keep the curved-Earth horizon in view at this AGL. */
export function farPlaneForAltitude(altitudeAGL: number): number {
  const altitude = Math.max(0, altitudeAGL);
  const geometricHorizon = Math.sqrt(altitude * (2 * EARTH_RADIUS_METRES + altitude));
  return THREE.MathUtils.clamp(geometricHorizon * 1.22, MIN_FLIGHT_FAR, MAX_FLIGHT_FAR);
}

/**
 * Holds the scene graph root and the player camera.
 *
 * Lighting, fog and background are owned entirely by `Atmosphere` — nothing
 * else should add lights here, or the day/night cycle ends up fighting a
 * second, static light rig.
 */
export class SceneManager {
  readonly scene = new THREE.Scene();
  /**
   * Near plane is 2 m, not the old 0.5 m.
   *
   * Depth precision is dominated by the near/far ratio, and at 0.5/30000 the
   * buffer had almost no resolution left past a few kilometres — which is
   * exactly where terrain tiles meet. Nothing is ever drawn within 2 m of the
   * eye (the closest is the cockpit view, ~9 m ahead of the aircraft origin), so
   * this is four times the depth resolution for free.
   */
  readonly camera = new THREE.PerspectiveCamera(70, 1, 2, 30000);

  constructor() {
    this.camera.position.set(0, 75, 170);
  }

  /**
   * Expand the view volume with the geometric horizon. A fixed 30 km far plane
   * clips the entire planet once the aircraft is tens of kilometres high,
   * making a valid climb look like a blank white reset below the clouds.
   */
  setViewAltitude(altitudeAGL: number): void {
    const far = farPlaneForAltitude(altitudeAGL);
    if (Math.abs(this.camera.far - far) < 250) return;
    this.camera.far = far;
    this.camera.updateProjectionMatrix();
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }
}
