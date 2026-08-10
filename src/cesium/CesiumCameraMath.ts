import type { GeodeticCoord } from "../world/GeoCoordinates";

/**
 * Frame conversion between the Three.js flight camera and Cesium's globe camera.
 *
 * The two engines describe the same viewpoint in different frames:
 *
 * - Three.js renders in *render-local* metres — X **west**, Y up, Z north —
 *   relative to `FloatingOrigin`'s current geodetic reference, which hops every
 *   few kilometres to keep 32-bit vertex precision usable. The westward X is
 *   what makes that frame right-handed, and therefore what makes this
 *   conversion a rotation rather than a reflection; see `enuToRenderLocal`.
 * - Cesium's camera lives in WGS84 ECEF (its `FIXED` frame), in double
 *   precision, with no origin shifting at all.
 *
 * So every frame we lift the render-local camera back into ECEF. The floating
 * origin then becomes invisible to Cesium: a rebase changes both the reference
 * point and the render-local coordinates, and the ECEF result is unchanged.
 * That is what stops the globe from jumping every 3 km.
 *
 * This module deliberately imports nothing from `cesium` at runtime — only the
 * WGS84 types — so it stays unit-testable under vitest's node environment,
 * which cannot load the Cesium bundle. `CesiumCameraBridge` is the thin layer
 * that applies these results to a live `Viewer`.
 */

export interface Vector3Like {
  x: number;
  y: number;
  z: number;
}

/** A camera pose expressed in render-local metres. */
export interface RenderLocalCameraState {
  /** Camera position, render-local metres (X west, Y up, Z north). */
  position: Vector3Like;
  /** Unit forward vector (Three's -Z), render-local. */
  forward: Vector3Like;
  /** Unit up vector (Three's +Y), render-local. */
  up: Vector3Like;
  /** Three.js vertical field of view, in radians. */
  fovYRadians: number;
  /** Viewport width / height. */
  aspect: number;
}

/** The same pose in the frame Cesium's camera expects. */
export interface CesiumCameraState {
  positionECEF: Vector3Like;
  directionECEF: Vector3Like;
  upECEF: Vector3Like;
  /** Value for `PerspectiveFrustum.fov` — see `cesiumFrustumFov`. */
  fovRadians: number;
}

export interface EnuBasis {
  east: Vector3Like;
  north: Vector3Like;
  up: Vector3Like;
}

/**
 * Local east/north/up unit vectors at a geodetic point, expressed in ECEF.
 *
 * These are the same three axes `getECEFToENUMatrix` uses, but kept as explicit
 * named vectors rather than a matrix: the render frame orders and *signs* its
 * axes differently from the geodetic convention (east, north, up), and silently
 * transposing a matrix across that mismatch is how sign errors get in.
 */
export function enuBasisECEF(refGeo: GeodeticCoord): EnuBasis {
  const lat = (refGeo.latitude * Math.PI) / 180;
  const lon = (refGeo.longitude * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);

  return {
    east: { x: -sinLon, y: cosLon, z: 0 },
    north: { x: -sinLat * cosLon, y: -sinLat * sinLon, z: cosLat },
    up: { x: cosLat * cosLon, y: cosLat * sinLon, z: sinLat }
  };
}

/**
 * Rotate a render-local ENU *direction* into ECEF.
 *
 * Direction only — no translation. Applying this to a position would drop the
 * origin offset and put the camera at the centre of the Earth.
 */
export function enuDirectionToECEF(vector: Vector3Like, refGeo: GeodeticCoord): Vector3Like {
  const basis = enuBasisECEF(refGeo);
  // Render-local axes are (X west, Y up, Z north), so X contributes *minus*
  // east. That single sign is what makes this map a rotation: with X as east the
  // determinant is −1, and a reflection handed to Cesium's camera produces a
  // globe that is the exact horizontal mirror of what Three draws over it.
  return {
    x: -vector.x * basis.east.x + vector.z * basis.north.x + vector.y * basis.up.x,
    y: -vector.x * basis.east.y + vector.z * basis.north.y + vector.y * basis.up.y,
    z: -vector.x * basis.east.z + vector.z * basis.north.z + vector.y * basis.up.z
  };
}

/**
 * Convert a Three.js vertical FOV into the value Cesium's `PerspectiveFrustum`
 * wants for `fov`.
 *
 * Cesium interprets `fov` as the *horizontal* angle whenever the viewport is
 * wider than it is tall, and as the vertical angle otherwise. Three's `fov` is
 * always vertical. Assigning one to the other directly gives a visibly wrong
 * zoom on any non-square viewport — which shows up as the Cesium terrain and
 * the Three aircraft disagreeing about scale.
 */
export function cesiumFrustumFov(fovYRadians: number, aspect: number): number {
  if (aspect <= 1) return fovYRadians;
  return 2 * Math.atan(aspect * Math.tan(fovYRadians / 2));
}

function normalize(vector: Vector3Like): Vector3Like {
  const length = Math.hypot(vector.x, vector.y, vector.z);
  if (length === 0) return { x: 0, y: 0, z: 1 };
  return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
}

/**
 * Lift a render-local camera pose into the ECEF frame Cesium draws in.
 *
 * `originECEF` is `FloatingOrigin.currentOriginECEF` and `refGeo` is
 * `currentRefGeodetic`; they describe the same point and must come from the
 * same frame, or the camera lands somewhere off the planet.
 */
export function renderLocalCameraToCesium(
  state: RenderLocalCameraState,
  originECEF: Vector3Like,
  refGeo: GeodeticCoord
): CesiumCameraState {
  const offset = enuDirectionToECEF(state.position, refGeo);

  return {
    positionECEF: {
      x: originECEF.x + offset.x,
      y: originECEF.y + offset.y,
      z: originECEF.z + offset.z
    },
    directionECEF: normalize(enuDirectionToECEF(state.forward, refGeo)),
    upECEF: normalize(enuDirectionToECEF(state.up, refGeo)),
    fovRadians: cesiumFrustumFov(state.fovYRadians, state.aspect)
  };
}
