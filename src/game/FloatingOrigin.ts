import * as THREE from "three";
import {
  ecefToENU,
  ecefToGeodetic,
  enuToECEF,
  geodeticToECEF,
  type ECEFCoord,
  type ENUCoord,
  type GeodeticCoord
} from "../world/GeoCoordinates";

export type RebaseCallback = (
  deltaENU: THREE.Vector3,
  oldOriginECEF: ECEFCoord,
  newOriginECEF: ECEFCoord
) => void;

/**
 * Rotation which expresses a vector from the old render-local ENU frame in the
 * new render-local ENU frame. Render coordinates are X=east, Y=up, Z=north.
 *
 * A floating-origin move is not only a translation: on a globe the tangent
 * frame rotates as latitude/longitude change. Keeping velocity and attitude in
 * the old frame is what made long flights and repeated climbs slowly acquire a
 * false pitch/roll component.
 */
export function renderFrameRotation(
  oldOriginECEF: ECEFCoord,
  newOriginECEF: ECEFCoord,
  target = new THREE.Quaternion()
): THREE.Quaternion {
  const basis = (ecef: ECEFCoord) => {
    const geo = ecefToGeodetic(ecef);
    const lat = THREE.MathUtils.degToRad(geo.latitude);
    const lon = THREE.MathUtils.degToRad(geo.longitude);
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);
    const sinLon = Math.sin(lon);
    const cosLon = Math.cos(lon);

    // Columns are local render X/east, Y/up and Z/north expressed in ECEF.
    return new THREE.Matrix4().makeBasis(
      new THREE.Vector3(-sinLon, cosLon, 0),
      new THREE.Vector3(cosLat * cosLon, cosLat * sinLon, sinLat),
      new THREE.Vector3(-sinLat * cosLon, -sinLat * sinLon, cosLat)
    );
  };

  const oldToECEF = basis(oldOriginECEF);
  const ecefToNew = basis(newOriginECEF).transpose();
  const oldToNew = ecefToNew.multiply(oldToECEF);
  return target.setFromRotationMatrix(oldToNew).normalize();
}

/** Convert a render-local point exactly between two floating-origin frames. */
export function rebaseRenderPosition(
  point: THREE.Vector3,
  oldOriginECEF: ECEFCoord,
  newOriginECEF: ECEFCoord,
  target = new THREE.Vector3()
): THREE.Vector3 {
  const oldRef = ecefToGeodetic(oldOriginECEF);
  const ecef = enuToECEF({ east: point.x, up: point.y, north: point.z }, oldRef);
  const next = ecefToENU(ecef, ecefToGeodetic(newOriginECEF));
  return target.set(next.east, next.up, next.north);
}

/**
 * Authoritative Floating Origin System
 *
 * Prevents 32-bit GPU floating-point precision loss when aircraft travels
 * thousands of kilometres around the planet. All rendering occurs relative to a
 * dynamic local origin anchor, while authoritative position is stored in double
 * precision ECEF / Geodetic coordinates.
 */
export class FloatingOrigin {
  /** Authoritative ECEF position of observer (aircraft / camera) */
  private observerECEF: ECEFCoord;
  /** Current local render origin in ECEF */
  private originECEF: ECEFCoord;
  /** Current local render origin in Geodetic coordinates */
  private refGeodetic: GeodeticCoord;

  /** Distance from current render origin (metres) before a rebase is triggered */
  readonly rebaseThreshold: number;

  private readonly listeners = new Set<RebaseCallback>();

  constructor(
    initialGeo: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 1000 },
    // A quarter of a planetary-region tile still retains centimetre-scale
    // Float32 precision, while avoiding repeated origin changes during a climb
    // or every few seconds in a fast jet. The rare remaining frame change is
    // atomic across physics, visuals and the camera.
    rebaseThreshold = 250_000
  ) {
    this.refGeodetic = { ...initialGeo };
    this.originECEF = geodeticToECEF(this.refGeodetic);
    this.observerECEF = { ...this.originECEF };
    this.rebaseThreshold = rebaseThreshold;
  }

  get currentOriginECEF(): Readonly<ECEFCoord> {
    return this.originECEF;
  }

  get currentRefGeodetic(): Readonly<GeodeticCoord> {
    return this.refGeodetic;
  }

  get currentObserverECEF(): Readonly<ECEFCoord> {
    return this.observerECEF;
  }

  get currentObserverGeodetic(): GeodeticCoord {
    return ecefToGeodetic(this.observerECEF);
  }

  /** Subscribe to origin rebase events */
  onRebase(callback: RebaseCallback): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  /**
   * Set global observer ECEF position and check if origin rebase is required.
   * Returns true if a rebase occurred.
   */
  setObserverECEF(ecef: ECEFCoord): boolean {
    this.observerECEF = { ...ecef };
    return this.checkRebase();
  }

  /**
   * Set global observer Geodetic position and check if origin rebase is required.
   */
  setObserverGeodetic(geo: GeodeticCoord): boolean {
    this.observerECEF = geodeticToECEF(geo);
    return this.checkRebase();
  }

  /**
   * Update observer from local ENU position relative to current render origin.
   */
  setObserverRenderLocal(localPos: THREE.Vector3): boolean {
    const enu: ENUCoord = { east: localPos.x, north: localPos.z, up: localPos.y };
    this.observerECEF = enuToECEF(enu, this.refGeodetic);
    return this.checkRebase();
  }

  /** Check if distance between observer ECEF and origin ECEF exceeds threshold */
  private checkRebase(): boolean {
    const dx = this.observerECEF.x - this.originECEF.x;
    const dy = this.observerECEF.y - this.originECEF.y;
    const dz = this.observerECEF.z - this.originECEF.z;
    const distSq = dx * dx + dy * dy + dz * dz;

    if (distSq >= this.rebaseThreshold * this.rebaseThreshold) {
      this.rebase();
      return true;
    }
    return false;
  }

  /** Manually trigger or force an origin rebase to the observer's current ECEF position */
  rebase(targetECEF?: ECEFCoord): void {
    const newOriginECEF = targetECEF ? { ...targetECEF } : { ...this.observerECEF };

    // Calculate displacement vector of NEW origin relative to OLD origin ENU frame
    const deltaENUCoord = ecefToENU(newOriginECEF, this.refGeodetic);
    const deltaENU = new THREE.Vector3(deltaENUCoord.east, deltaENUCoord.up, deltaENUCoord.north);

    const oldOriginECEF = { ...this.originECEF };
    this.originECEF = newOriginECEF;
    this.refGeodetic = ecefToGeodetic(newOriginECEF);

    // Notify listeners so they can shift their local render meshes/positions by -deltaENU
    for (const listener of this.listeners) {
      listener(deltaENU, oldOriginECEF, newOriginECEF);
    }
  }

  /** Convert global ECEF position to current render-local ENU Vector3 */
  ecefToRenderLocal(ecef: ECEFCoord, target = new THREE.Vector3()): THREE.Vector3 {
    const enu = ecefToENU(ecef, this.refGeodetic);
    return target.set(enu.east, enu.up, enu.north);
  }

  /** Convert current render-local ENU Vector3 to global ECEF position */
  renderLocalToECEF(localPos: THREE.Vector3): ECEFCoord {
    const enu: ENUCoord = { east: localPos.x, north: localPos.z, up: localPos.y };
    return enuToECEF(enu, this.refGeodetic);
  }

  /** Convert global Geodetic position to current render-local ENU Vector3 */
  geodeticToRenderLocal(geo: GeodeticCoord, target = new THREE.Vector3()): THREE.Vector3 {
    const ecef = geodeticToECEF(geo);
    return this.ecefToRenderLocal(ecef, target);
  }

  /** Convert current render-local ENU Vector3 to global Geodetic position */
  renderLocalToGeodetic(localPos: THREE.Vector3): GeodeticCoord {
    const ecef = this.renderLocalToECEF(localPos);
    return ecefToGeodetic(ecef);
  }
}
