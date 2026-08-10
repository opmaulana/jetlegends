import { describe, expect, it } from "vitest";
import {
  cesiumFrustumFov,
  enuBasisECEF,
  enuDirectionToECEF,
  renderLocalCameraToCesium,
  type RenderLocalCameraState
} from "../../src/cesium/CesiumCameraMath";
import {
  ecefToENU,
  geodeticToECEF,
  type GeodeticCoord
} from "../../src/world/GeoCoordinates";

const NULL_ISLAND: GeodeticCoord = { latitude: 0, longitude: 0, altitude: 0 };

function baseState(overrides: Partial<RenderLocalCameraState> = {}): RenderLocalCameraState {
  return {
    position: { x: 0, y: 0, z: 0 },
    forward: { x: 0, y: 0, z: 1 },
    up: { x: 0, y: 1, z: 0 },
    fovYRadians: (70 * Math.PI) / 180,
    aspect: 1,
    ...overrides
  };
}

describe("enuBasisECEF", () => {
  it("matches the known ECEF axes at 0N 0E", () => {
    const basis = enuBasisECEF(NULL_ISLAND);
    // At the equator on the prime meridian: up is +X, east is +Y, north is +Z.
    expect(basis.up).toEqual({ x: 1, y: 0, z: 0 });
    expect(basis.east.x).toBeCloseTo(0, 12);
    expect(basis.east.y).toBeCloseTo(1, 12);
    expect(basis.north.z).toBeCloseTo(1, 12);
  });

  it("produces a right-handed orthonormal frame away from the origin", () => {
    const basis = enuBasisECEF({ latitude: 48.8584, longitude: 2.2945, altitude: 0 });
    const length = (v: { x: number; y: number; z: number }) => Math.hypot(v.x, v.y, v.z);
    expect(length(basis.east)).toBeCloseTo(1, 12);
    expect(length(basis.north)).toBeCloseTo(1, 12);
    expect(length(basis.up)).toBeCloseTo(1, 12);

    const dot = (a: typeof basis.east, b: typeof basis.east) =>
      a.x * b.x + a.y * b.y + a.z * b.z;
    expect(dot(basis.east, basis.north)).toBeCloseTo(0, 12);
    expect(dot(basis.east, basis.up)).toBeCloseTo(0, 12);
    expect(dot(basis.north, basis.up)).toBeCloseTo(0, 12);
  });
});

describe("enuDirectionToECEF", () => {
  it("preserves length, because the basis is orthonormal", () => {
    const rotated = enuDirectionToECEF(
      { x: 3, y: -4, z: 12 },
      { latitude: -33.8688, longitude: 151.2093, altitude: 0 }
    );
    expect(Math.hypot(rotated.x, rotated.y, rotated.z)).toBeCloseTo(13, 9);
  });

  it("maps render-local up (+Y) onto the geodetic surface normal", () => {
    const up = enuDirectionToECEF({ x: 0, y: 1, z: 0 }, NULL_ISLAND);
    expect(up.x).toBeCloseTo(1, 12);
    expect(up.y).toBeCloseTo(0, 12);
    expect(up.z).toBeCloseTo(0, 12);
  });
});

describe("cesiumFrustumFov", () => {
  it("passes a vertical FOV through unchanged on a square viewport", () => {
    const fovY = (70 * Math.PI) / 180;
    expect(cesiumFrustumFov(fovY, 1)).toBeCloseTo(fovY, 12);
  });

  it("widens to a horizontal FOV when the viewport is wider than tall", () => {
    const fovY = (70 * Math.PI) / 180;
    const wide = cesiumFrustumFov(fovY, 16 / 9);
    // Cesium reads `fov` as horizontal once width > height, so the value must
    // grow — feeding it the vertical angle directly would over-zoom the globe
    // and desynchronise it from the Three.js aircraft.
    expect(wide).toBeGreaterThan(fovY);
    expect(Math.tan(wide / 2)).toBeCloseTo((16 / 9) * Math.tan(fovY / 2), 12);
  });
});

describe("renderLocalCameraToCesium", () => {
  it("places a camera 1000 m up along the local surface normal", () => {
    const originECEF = geodeticToECEF(NULL_ISLAND);
    const result = renderLocalCameraToCesium(
      baseState({ position: { x: 0, y: 1000, z: 0 } }),
      originECEF,
      NULL_ISLAND
    );
    expect(result.positionECEF.x).toBeCloseTo(originECEF.x + 1000, 6);
    expect(result.positionECEF.y).toBeCloseTo(originECEF.y, 6);
    expect(result.positionECEF.z).toBeCloseTo(originECEF.z, 6);
  });

  it("returns unit direction and up vectors", () => {
    const result = renderLocalCameraToCesium(
      baseState({ forward: { x: 0, y: 0, z: 7 }, up: { x: 0, y: 3, z: 0 } }),
      geodeticToECEF(NULL_ISLAND),
      NULL_ISLAND
    );
    const length = (v: { x: number; y: number; z: number }) => Math.hypot(v.x, v.y, v.z);
    expect(length(result.directionECEF)).toBeCloseTo(1, 12);
    expect(length(result.upECEF)).toBeCloseTo(1, 12);
  });

  /**
   * The property the whole bridge exists for. `FloatingOrigin` rebases roughly
   * every 3 km; if the ECEF result depended on which origin was current, the
   * Cesium globe would visibly jump at every rebase while the Three.js aircraft
   * stayed put.
   */
  it("is invariant under a floating-origin rebase", () => {
    const target: GeodeticCoord = { latitude: 27.9881, longitude: 86.925, altitude: 9500 };
    const targetECEF = geodeticToECEF(target);

    const originA: GeodeticCoord = { latitude: 27.98, longitude: 86.92, altitude: 0 };
    const originB: GeodeticCoord = { latitude: 28.05, longitude: 87.01, altitude: 0 };

    const poseIn = (origin: GeodeticCoord) => {
      const enu = ecefToENU(targetECEF, origin);
      // Render-local axes are (west, up, north) — see `enuToRenderLocal`.
      return renderLocalCameraToCesium(
        baseState({ position: { x: -enu.east, y: enu.up, z: enu.north } }),
        geodeticToECEF(origin),
        origin
      );
    };

    const a = poseIn(originA);
    const b = poseIn(originB);

    // Sub-millimetre agreement across origins ~10 km apart.
    expect(a.positionECEF.x).toBeCloseTo(b.positionECEF.x, 3);
    expect(a.positionECEF.y).toBeCloseTo(b.positionECEF.y, 3);
    expect(a.positionECEF.z).toBeCloseTo(b.positionECEF.z, 3);

    // And it must actually be the point we asked for, not merely self-consistent.
    expect(a.positionECEF.x).toBeCloseTo(targetECEF.x, 3);
    expect(a.positionECEF.y).toBeCloseTo(targetECEF.y, 3);
    expect(a.positionECEF.z).toBeCloseTo(targetECEF.z, 3);
  });
});
