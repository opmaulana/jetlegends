import * as THREE from "three";

/**
 * WGS84 Ellipsoid Constants & Geospatial Coordinates Math
 *
 * Provides high-precision conversions between Geodetic (Lat, Lon, Alt MSL),
 * Earth-Centered Earth-Fixed (ECEF), and Local Tangent East-North-Up (ENU)
 * coordinate systems.
 */

// WGS84 Parameters
export const WGS84_A = 6378137.0; // Semi-major axis in metres
export const WGS84_F = 1.0 / 298.257223563; // Flattening
export const WGS84_B = WGS84_A * (1.0 - WGS84_F); // Semi-minor axis (~6356752.3142)
export const WGS84_E2 = (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / (WGS84_A * WGS84_A); // First eccentricity squared (~0.00669437999)
export const WGS84_EP2 = (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / (WGS84_B * WGS84_B); // Second eccentricity squared

export interface GeodeticCoord {
  /** Latitude in degrees (-90 to +90) */
  latitude: number;
  /** Longitude in degrees (-180 to +180) */
  longitude: number;
  /** Altitude above WGS84 ellipsoid (mean sea level approximation) in metres */
  altitude: number;
}

export interface ECEFCoord {
  x: number;
  y: number;
  z: number;
}

export interface ENUCoord {
  east: number;
  north: number;
  up: number;
}

/**
 * The render frame, and why its X axis points **west**.
 *
 * ```
 *   RENDER-LOCAL   X = west   Y = up   Z = north
 *   BODY           X = left   Y = up   Z = forward
 * ```
 *
 * Both look wrong at first glance and both are deliberate. The obvious
 * labelling — X east, Y up, Z north — cannot be used, because it is
 * **left-handed**: geographically `East × Up = −North`, while Three's algebra
 * insists `X × Y = Z`. A left-handed frame renders as a mirror image of itself,
 * and for a long time this codebase had two of them — one for the world and one
 * for the airframe — which cancelled, so the flight model was geographically
 * correct and nobody noticed.
 *
 * What did not cancel was the composite. Cesium draws the globe from true ECEF
 * through `CesiumCameraMath`, and a reflection cannot be expressed as a camera
 * rotation, so the two renderers produced horizontal mirror images of each
 * other. On screen that is an aircraft which appears to swing away from the
 * runway it is parked on, the further the camera is dragged around it — the
 * disagreement is invisible from dead astern and maximal at ninety degrees.
 *
 * Flipping one axis in each frame makes both right-handed and leaves their
 * composition — which is what the flight model actually sees — untouched:
 *
 * ```
 *   West × Up   = North   ✓   (render frame)
 *   left × up   = back    ✓   (body frame)
 * ```
 *
 * Identity orientation is still "facing north with the right wing east", a
 * right bank is still a right turn, and 090 is still east. See
 * `renderFrameHandedness.test.ts`, which pins all of that down.
 *
 * Convert through `enuToRenderLocal` / `renderLocalToEnu` rather than writing
 * the sign by hand. Every place that reads a raw `.x` as "east" is a bug
 * waiting to happen, and these two functions are where the convention lives.
 */
export function enuToRenderLocal(enu: ENUCoord, target: THREE.Vector3): THREE.Vector3 {
  return target.set(-enu.east, enu.up, enu.north);
}

/** Render-local metres back into east/north/up. See `enuToRenderLocal`. */
export function renderLocalToEnu(local: { x: number; y: number; z: number }): ENUCoord {
  return { east: -local.x, north: local.z, up: local.y };
}

/**
 * A compass heading (clockwise from true north) as a render-frame yaw, and back.
 *
 * The two are negatives of each other, and that is not an arbitrary sign: a
 * compass heading runs *clockwise* seen from above, while a positive rotation
 * about the render frame's up axis is counter-clockwise. Every place a
 * geographic bearing meets the render frame — a spawn heading, a runway
 * heading, a wind direction, the HUD readout — needs this conversion, and
 * naming it is what stops the two kinds of angle being silently mixed.
 */
export function headingToRenderYaw(headingRadians: number): number {
  return -headingRadians;
}

/** Render-frame yaw back to a compass heading. See `headingToRenderYaw`. */
export function renderYawToHeading(yawRadians: number): number {
  return -yawRadians;
}

/** Radius of curvature in the prime vertical */
export function getPrimeVerticalRadius(latRad: number): number {
  const sinLat = Math.sin(latRad);
  return WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
}

/** Convert Geodetic (Lat/Lon in degrees, Alt in metres) to ECEF (metres) */
export function geodeticToECEF(geo: GeodeticCoord): ECEFCoord {
  const latRad = THREE.MathUtils.degToRad(geo.latitude);
  const lonRad = THREE.MathUtils.degToRad(geo.longitude);
  const N = getPrimeVerticalRadius(latRad);

  const cosLat = Math.cos(latRad);
  const sinLat = Math.sin(latRad);
  const cosLon = Math.cos(lonRad);
  const sinLon = Math.sin(lonRad);

  return {
    x: (N + geo.altitude) * cosLat * cosLon,
    y: (N + geo.altitude) * cosLat * sinLon,
    z: (N * (1.0 - WGS84_E2) + geo.altitude) * sinLat
  };
}

/** Convert ECEF (metres) to Geodetic (Lat/Lon in degrees, Alt in metres) using Bowring's formulation */
export function ecefToGeodetic(ecef: ECEFCoord): GeodeticCoord {
  const { x, y, z } = ecef;
  const p = Math.hypot(x, y);

  if (p < 1e-6) {
    // Polar degenerate case
    const lat = z >= 0 ? 90 : -90;
    const alt = Math.abs(z) - WGS84_B;
    return { latitude: lat, longitude: 0, altitude: alt };
  }

  const theta = Math.atan2(z * WGS84_A, p * WGS84_B);
  const sinTheta = Math.sin(theta);
  const cosTheta = Math.cos(theta);

  const latRad = Math.atan2(
    z + WGS84_EP2 * WGS84_B * sinTheta * sinTheta * sinTheta,
    p - WGS84_E2 * WGS84_A * cosTheta * cosTheta * cosTheta
  );
  const lonRad = Math.atan2(y, x);

  const N = getPrimeVerticalRadius(latRad);
  const cosLat = Math.cos(latRad);
  const sinLat = Math.sin(latRad);

  let altitude: number;
  if (Math.abs(latRad) < 1.0) {
    altitude = p / cosLat - N;
  } else {
    altitude = z / sinLat - N * (1.0 - WGS84_E2);
  }

  return {
    latitude: THREE.MathUtils.radToDeg(latRad),
    longitude: wrapLongitudeDeg(THREE.MathUtils.radToDeg(lonRad)),
    altitude
  };
}

/** Wrap longitude in degrees to [-180, 180] */
export function wrapLongitudeDeg(lonDeg: number): number {
  if (lonDeg === 180) return 180;
  let wrapped = (lonDeg + 180) % 360;
  if (wrapped < 0) wrapped += 360;
  return wrapped - 180;
}

/** Clamp latitude in degrees to [-90, 90] */
export function clampLatitudeDeg(latDeg: number): number {
  return THREE.MathUtils.clamp(latDeg, -90, 90);
}

/** Convert ECEF coordinate to Local ENU relative to a reference Geodetic origin */
export function ecefToENU(ecef: ECEFCoord, refGeo: GeodeticCoord): ENUCoord {
  const refECEF = geodeticToECEF(refGeo);
  const dx = ecef.x - refECEF.x;
  const dy = ecef.y - refECEF.y;
  const dz = ecef.z - refECEF.z;

  const latRad = THREE.MathUtils.degToRad(refGeo.latitude);
  const lonRad = THREE.MathUtils.degToRad(refGeo.longitude);

  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLon = Math.sin(lonRad);
  const cosLon = Math.cos(lonRad);

  const east = -sinLon * dx + cosLon * dy;
  const north = -sinLat * cosLon * dx - sinLat * sinLon * dy + cosLat * dz;
  const up = cosLat * cosLon * dx + cosLat * sinLon * dy + sinLat * dz;

  return { east, north, up };
}

/** Convert Local ENU coordinate relative to a reference Geodetic origin to ECEF */
export function enuToECEF(enu: ENUCoord, refGeo: GeodeticCoord): ECEFCoord {
  const refECEF = geodeticToECEF(refGeo);

  const latRad = THREE.MathUtils.degToRad(refGeo.latitude);
  const lonRad = THREE.MathUtils.degToRad(refGeo.longitude);

  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLon = Math.sin(lonRad);
  const cosLon = Math.cos(lonRad);

  const dx = -sinLon * enu.east - sinLat * cosLon * enu.north + cosLat * cosLon * enu.up;
  const dy = cosLon * enu.east - sinLat * sinLon * enu.north + cosLat * sinLon * enu.up;
  const dz = cosLat * enu.north + sinLat * enu.up;

  return {
    x: refECEF.x + dx,
    y: refECEF.y + dy,
    z: refECEF.z + dz
  };
}

/** Get the 3x3 rotation matrix from ECEF to local ENU at a reference geodetic point */
export function getECEFToENUMatrix(refGeo: GeodeticCoord, target = new THREE.Matrix3()): THREE.Matrix3 {
  const latRad = THREE.MathUtils.degToRad(refGeo.latitude);
  const lonRad = THREE.MathUtils.degToRad(refGeo.longitude);

  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLon = Math.sin(lonRad);
  const cosLon = Math.cos(lonRad);

  // Column-major order for Three.js Matrix3
  target.set(
    -sinLon, cosLon, 0,
    -sinLat * cosLon, -sinLat * sinLon, cosLat,
    cosLat * cosLon, cosLat * sinLon, sinLat
  );

  return target;
}

/** Get surface normal in ECEF frame for a given latitude and longitude */
export function getSurfaceNormalECEF(latDeg: number, lonDeg: number): THREE.Vector3 {
  const latRad = THREE.MathUtils.degToRad(latDeg);
  const lonRad = THREE.MathUtils.degToRad(lonDeg);

  const cosLat = Math.cos(latRad);
  const sinLat = Math.sin(latRad);
  const cosLon = Math.cos(lonRad);
  const sinLon = Math.sin(lonRad);

  return new THREE.Vector3(cosLat * cosLon, cosLat * sinLon, sinLat).normalize();
}

/** Calculate Great-Circle (Haversine) distance in metres between two geodetic points */
export function haversineDistance(geo1: GeodeticCoord, geo2: GeodeticCoord): number {
  const lat1 = THREE.MathUtils.degToRad(geo1.latitude);
  const lat2 = THREE.MathUtils.degToRad(geo2.latitude);
  const dLat = lat2 - lat1;
  const dLon = THREE.MathUtils.degToRad(geo2.longitude - geo1.longitude);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return WGS84_A * c;
}

/** Calculate initial bearing in degrees (0 to 360) from geo1 to geo2 */
export function initialBearing(geo1: GeodeticCoord, geo2: GeodeticCoord): number {
  const lat1 = THREE.MathUtils.degToRad(geo1.latitude);
  const lat2 = THREE.MathUtils.degToRad(geo2.latitude);
  const dLon = THREE.MathUtils.degToRad(geo2.longitude - geo1.longitude);

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

  const bearingRad = Math.atan2(y, x);
  const bearingDeg = THREE.MathUtils.radToDeg(bearingRad);
  return (bearingDeg + 360) % 360;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Web-Mercator (DEM tile) projection
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Real elevation tiles (Terrarium, Mapbox RGB) are published in Web-Mercator,
 * while the globe quadtree tiles the planet geographically. These helpers are
 * the bridge: they answer "which DEM pixel covers this latitude/longitude", and
 * they are shared so the sampler, the pre-warmer and the tests all agree on the
 * projection rather than each reimplementing it.
 */

/** Latitude beyond which Web-Mercator diverges; the poles are not tiled. */
export const MERCATOR_LAT_LIMIT = 85.05112878;

/** Edge length of one DEM tile, in pixels. */
export const MERCATOR_TILE_PIXELS = 256;

/** Earth's equatorial circumference, metres — the Web-Mercator world width. */
export const EQUATORIAL_CIRCUMFERENCE = 40_075_016.686;

/** Fractional pixel coordinate in the global Mercator raster at zoom `z`. */
export function mercatorGlobalPixel(
  latDeg: number,
  lonDeg: number,
  z: number
): { gx: number; gy: number } {
  const n = Math.pow(2, z);
  const lat = Math.max(-MERCATOR_LAT_LIMIT, Math.min(MERCATOR_LAT_LIMIT, latDeg));
  const lon = ((((lonDeg + 180) % 360) + 360) % 360) - 180;
  const latRad = (lat * Math.PI) / 180;
  const xWorld = ((lon + 180) / 360) * n;
  const yWorld = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { gx: xWorld * MERCATOR_TILE_PIXELS, gy: yWorld * MERCATOR_TILE_PIXELS };
}

/** The `"z/x/y"` DEM tile covering a point, plus the pixel within it. */
export function mercatorTileSample(
  latDeg: number,
  lonDeg: number,
  z: number
): { id: string; px: number; py: number } {
  const { gx, gy } = mercatorGlobalPixel(latDeg, lonDeg, z);
  const worldPixels = Math.pow(2, z) * MERCATOR_TILE_PIXELS;
  const px = ((gx % worldPixels) + worldPixels) % worldPixels;
  const py = Math.max(0, Math.min(worldPixels - 1, gy));
  const tx = Math.floor(px / MERCATOR_TILE_PIXELS);
  const ty = Math.floor(py / MERCATOR_TILE_PIXELS);
  return {
    id: `${z}/${tx}/${ty}`,
    px: Math.floor(px) - tx * MERCATOR_TILE_PIXELS,
    py: Math.floor(py) - ty * MERCATOR_TILE_PIXELS
  };
}

/** Ground resolution of one DEM pixel at a given zoom and latitude, metres. */
export function mercatorMetersPerPixel(zoom: number, latDeg: number): number {
  const latitudeScale = Math.cos((latDeg * Math.PI) / 180);
  return (
    (EQUATORIAL_CIRCUMFERENCE * Math.abs(latitudeScale)) /
    (MERCATOR_TILE_PIXELS * Math.pow(2, zoom))
  );
}
