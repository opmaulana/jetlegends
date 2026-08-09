import * as THREE from "three";

/** Shadow strength close to the runway, fading as the aircraft climbs away. */
export function aircraftShadowOpacity(
  altitudeAGL: number,
  daylight: number,
  cloudiness: number
): number {
  const proximity = 1 - THREE.MathUtils.smoothstep(Math.max(0, altitudeAGL), 18, 260);
  const sun = THREE.MathUtils.clamp(daylight, 0, 1);
  const cloudSoftening = THREE.MathUtils.lerp(1, 0.38, THREE.MathUtils.clamp(cloudiness, 0, 1));
  return 0.5 * proximity * sun * cloudSoftening;
}

/**
 * Transparent receiver used only where Cesium owns the visible tarmac.
 *
 * Cesium and Three render into separate canvases, so a Three aircraft cannot
 * write into Cesium's terrain shadow buffer. This local receiver follows the
 * ground below the jet and composites only the real PCF aircraft shadow over
 * the globe; the rest of the plane is fully transparent.
 */
export class AircraftGroundShadow {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShadowMaterial>;
  private readonly material: THREE.ShadowMaterial;
  /**
   * The receiver's height, low-pass filtered.
   *
   * The raw ground query snaps at the runway boundary — the tarmac is a flat
   * plane, the terrain beyond it is not — so the shadow used to pop the frame
   * the wheels crossed the edge on takeoff. Easing the plane toward the queried
   * height over a fraction of a second turns that step into a glide. Seeded from
   * the first visible frame (see `seeded`) so it does not slide in from a stale
   * height when the shadow reappears after a spell airborne.
   */
  private smoothedHeight = 0;
  private seeded = false;

  constructor() {
    this.material = new THREE.ShadowMaterial({
      color: 0x07101a,
      opacity: 0,
      transparent: true,
      depthWrite: false,
      toneMapped: false
    });
    // A firmer depth bias than the original −1/−1: the receiver sits right on
    // the composited tarmac, and too small an offset let the two flicker in and
    // out of each other (z-fighting) during the ground roll.
    this.material.polygonOffset = true;
    this.material.polygonOffsetFactor = -3;
    this.material.polygonOffsetUnits = -3;

    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.material);
    this.mesh.name = "aircraft-tarmac-shadow-receiver";
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.renderOrder = -10;
    this.mesh.visible = false;
  }

  update(
    aircraftPosition: THREE.Vector3,
    groundHeight: number,
    altitudeAGL: number,
    visualSpan: number,
    daylight: number,
    cloudiness: number,
    enabled: boolean,
    dt: number
  ): boolean {
    const opacity = enabled
      ? aircraftShadowOpacity(altitudeAGL, daylight, cloudiness)
      : 0;
    const visible = opacity > 0.008;
    // Seed the filter the frame the shadow appears, then ease from there, so a
    // reappearing shadow does not glide up from wherever it was last visible.
    if (!visible || !this.seeded) {
      this.smoothedHeight = groundHeight;
      this.seeded = visible;
    } else {
      // dt-correct exponential smoothing (~0.18 s time constant): fast enough to
      // stay under the jet, slow enough to swallow the runway-edge step.
      const alpha = 1 - Math.exp(-dt / 0.18);
      this.smoothedHeight += (groundHeight - this.smoothedHeight) * alpha;
    }

    this.mesh.visible = visible;
    this.material.opacity = opacity;
    if (!visible) return false;

    this.mesh.position.set(aircraftPosition.x, this.smoothedHeight + 0.06, aircraftPosition.z);
    const footprint = THREE.MathUtils.clamp(visualSpan * 4, 56, 220);
    this.mesh.scale.set(footprint, footprint, 1);
    return true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
