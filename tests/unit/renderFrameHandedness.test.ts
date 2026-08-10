import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  enuBasisECEF,
  enuDirectionToECEF,
  renderLocalCameraToCesium
} from "../../src/cesium/CesiumCameraMath";
import { BODY_FORWARD, BODY_RIGHT, BODY_UP } from "../../src/aircraft/FlightDynamics";
import { geodeticToECEF, headingToRenderYaw } from "../../src/world/GeoCoordinates";
import { FloatingOrigin } from "../../src/game/FloatingOrigin";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput
} from "../../src/aircraft/FlightDynamics";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * Which way round the world is, and why both renderers now agree about it.
 *
 * ## The defect these were written for
 *
 * The game composites two renderers over one another: Cesium draws the globe,
 * the terrain and the runway, and Three draws the aircraft, its effects and
 * live traffic on top. They are handed the same camera pose, and they produce
 * **horizontal mirror images of each other**.
 *
 * A mirror about the screen's vertical axis is invisible when the subject is
 * symmetric about the screen centreline — which is exactly the parked,
 * viewed-from-dead-astern case — and grows to a maximum as the view orbits.
 * That is the reported symptom: an aircraft that appears to swing away from the
 * runway it is sitting on, the more the camera is dragged.
 *
 * ## Where it comes from
 *
 * There were two mirrors in the codebase and they cancelled:
 *
 * ```
 *   WORLD FRAME   X = east, Y = up, Z = north
 *                 East × Up = −North          → left-handed
 *
 *   BODY FRAME    X = right, Y = up, Z = forward
 *                 right × up = forward        → left-handed
 * ```
 *
 * Flipping one axis in each — X to west in the render frame, right to −X in the
 * body frame — makes both right-handed and leaves their composition alone, so
 * the flight model is untouched and the composite comes into agreement.
 *
 * Because both are mirrored, the *flight model* is geographically correct:
 * banking right really does turn the aircraft east from a northerly heading,
 * and `renderLocalToGeodetic` really does put the aeroplane where it should be.
 * Every physics and navigation test in this suite passes, and correctly so.
 *
 * What does not survive is the composite. Three renders that left-handed world
 * with right-handed algebra, so its *image* is mirrored; Cesium is handed the
 * same frame through `enuDirectionToECEF`, a determinant −1 map, and draws the
 * un-mirrored truth. The two images then disagree by a reflection.
 *
 * ## What these tests are for
 *
 * Keeping it fixed. Both frames are asserted right-handed, the two renderers
 * are asserted to agree about which way is right at every azimuth, and the
 * flight-model properties that the migration could have inverted — a right bank
 * being a right turn, 090 being east — are pinned separately.
 *
 * The previous `cesiumCameraBridge` test checked that the basis is orthonormal
 * and called it "right-handed". Orthonormal does not imply right-handed — a
 * reflection is perfectly orthonormal — which is why the defect survived it.
 */

interface Vec {
  x: number;
  y: number;
  z: number;
}

const cross = (a: Vec, b: Vec): Vec => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x
});
const dot = (a: Vec, b: Vec): number => a.x * b.x + a.y * b.y + a.z * b.z;

/** Determinant of the render-local → ECEF map, from its images of the axes. */
function renderToEcefDeterminant(refGeo: {
  latitude: number;
  longitude: number;
  altitude: number;
}): number {
  const X = enuDirectionToECEF({ x: 1, y: 0, z: 0 }, refGeo);
  const Y = enuDirectionToECEF({ x: 0, y: 1, z: 0 }, refGeo);
  const Z = enuDirectionToECEF({ x: 0, y: 0, z: 1 }, refGeo);
  return dot(cross(X, Y), Z);
}

const KJFK = { latitude: 40.6413, longitude: -73.7781, altitude: 0 };
const EQUATOR = { latitude: 0, longitude: 0, altitude: 0 };
const SOUTHERN = { latitude: -33.87, longitude: 151.21, altitude: 0 };

describe("the geographic basis itself is sound", () => {
  it("builds a genuinely right-handed east/north/up triad in ECEF", () => {
    // `enuBasisECEF` is not the problem, and this is what says so: the three
    // vectors it returns are the real geographic axes, in the real order.
    for (const ref of [KJFK, EQUATOR, SOUTHERN]) {
      const basis = enuBasisECEF(ref);
      expect(dot(cross(basis.east, basis.north), basis.up)).toBeCloseTo(1, 9);
      // Orthonormal too, which is what the existing bridge test checks — and
      // which, on its own, a reflection would also satisfy.
      expect(dot(basis.east, basis.north)).toBeCloseTo(0, 9);
      expect(dot(basis.north, basis.up)).toBeCloseTo(0, 9);
      expect(dot(basis.east, basis.up)).toBeCloseTo(0, 9);
    }
  });

  it("places render-local positions at their true geographic points", () => {
    // The half of the system that is *correct*, and which any fix must keep
    // correct: 1 km "north" in render-local really is 1 km north on the globe.
    const basis = enuBasisECEF(KJFK);
    const north = enuDirectionToECEF({ x: 0, y: 0, z: 1_000 }, KJFK);
    const west = enuDirectionToECEF({ x: 1_000, y: 0, z: 0 }, KJFK);
    const up = enuDirectionToECEF({ x: 0, y: 1_000, z: 0 }, KJFK);

    expect(dot(north, basis.north)).toBeCloseTo(1_000, 3);
    // +X is west, so it is 1 km in the *negative* east direction.
    expect(dot(west, basis.east)).toBeCloseTo(-1_000, 3);
    expect(dot(up, basis.up)).toBeCloseTo(1_000, 3);
  });
});

describe("both frames are right-handed", () => {
  it("maps render-local to ECEF through a rotation, not a reflection", () => {
    // Determinant +1 is the whole fix in one number. It was −1 while X was
    // labelled east, because East × Up = −North while Three's algebra insists
    // X × Y = Z — and a reflection handed to Cesium's camera cannot be undone
    // by any rotation, which is why the two renderers mirrored each other.
    for (const ref of [KJFK, EQUATOR, SOUTHERN]) {
      expect(renderToEcefDeterminant(ref)).toBeCloseTo(1, 9);
    }
  });

  it("gives the aircraft a right-handed body frame", () => {
    // For any real aeroplane `right × up` points *backwards*: East × Up =
    // −North, and north is where the nose is when you are facing north. With
    // the right wing at −X that is exactly what this frame does.
    const rightCrossUp = cross(BODY_RIGHT, BODY_UP);
    expect(dot(rightCrossUp, BODY_FORWARD)).toBeCloseTo(-1, 9);
  });
});

describe("the flight model survived the migration intact", () => {
  it("turns the aircraft east when it banks right from a northerly heading", () => {
    // The property the migration was most likely to break. Flipping the world
    // frame *alone* — the obvious one-line fix — inverts it, and the aeroplane
    // starts turning left when the pilot banks right. Both frames had to move
    // together, and this is what says they did.
    const heading = 0; // north
    const orientation = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(BODY_UP.x, BODY_UP.y, BODY_UP.z),
      heading
    );
    const forward = new THREE.Vector3(BODY_FORWARD.x, BODY_FORWARD.y, BODY_FORWARD.z)
      .applyQuaternion(orientation);
    const right = new THREE.Vector3(BODY_RIGHT.x, BODY_RIGHT.y, BODY_RIGHT.z)
      .applyQuaternion(orientation);

    // Facing north …
    const forwardECEF = enuDirectionToECEF(forward, KJFK);
    const basis = enuBasisECEF(KJFK);
    expect(dot(forwardECEF, basis.north)).toBeCloseTo(1, 9);

    // … the right wing points east, which is what makes a right bank a right
    // turn. Both frames are mirrored, so the composition is not.
    const rightECEF = enuDirectionToECEF(right, KJFK);
    expect(dot(rightECEF, basis.east)).toBeCloseTo(1, 9);
  });

  it("reads compass heading correctly out of the same frame", () => {
    // 090 really is east. Navigation, the compass ribbon and the minimap all
    // depend on this and all of them are right today.
    const basis = enuBasisECEF(KJFK);
    for (const degrees of [0, 45, 90, 180, 270]) {
      const radians = (degrees * Math.PI) / 180;
      const orientation = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(BODY_UP.x, BODY_UP.y, BODY_UP.z),
        headingToRenderYaw(radians)
      );
      const forward = new THREE.Vector3(BODY_FORWARD.x, BODY_FORWARD.y, BODY_FORWARD.z)
        .applyQuaternion(orientation);
      // What the game reports …
      const reported = Math.atan2(-forward.x, forward.z);
      expect(((reported * 180) / Math.PI + 360) % 360).toBeCloseTo(degrees, 6);

      // … and where the nose actually points on the globe.
      const ecef = enuDirectionToECEF(forward, KJFK);
      const trueHeading =
        (Math.atan2(dot(ecef, basis.east), dot(ecef, basis.north)) * 180) / Math.PI;
      expect(((trueHeading + 360) % 360)).toBeCloseTo(degrees, 6);
    }
  });
});

describe("the two renderers agree about which way is right", () => {
  /**
   * Where a world point lands, left or right of screen centre, in each engine.
   *
   * Both cameras use the same convention — screen-right is `forward × up` in
   * their own frame — so with a rotation between the frames the two answers
   * would always agree. With a reflection they never do.
   */
  function screenSide(azimuth: number): { three: number; cesium: number; ahead: boolean } {
    // A camera orbiting the feature at `azimuth`, looking inward and level, so
    // the feature is always comfortably in front of the eye. A point *behind*
    // the camera projects with a negative w and its screen-x comes out mirrored
    // — mathematically valid and completely meaningless, and it would make this
    // test report a disagreement where there is none.
    const feature = new THREE.Vector3(1_000, 0, 1_000);
    const forward = new THREE.Vector3(Math.sin(azimuth), -0.15, Math.cos(azimuth)).normalize();
    const position = feature.clone().addScaledVector(forward, -900);
    const up = new THREE.Vector3(0, 1, 0);
    // Something off to one side of the feature, so there is a horizontal offset
    // to disagree about at all.
    const target = feature.clone().add(new THREE.Vector3(300, 0, -300));

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 1, 100_000);
    camera.position.copy(position);
    camera.up.copy(up);
    camera.lookAt(position.clone().add(forward));
    camera.updateMatrixWorld();
    const projected = target.clone().project(camera);

    const cesium = renderLocalCameraToCesium(
      { position, forward, up, fovYRadians: 1, aspect: 16 / 9 },
      { x: 0, y: 0, z: 0 },
      KJFK
    );
    const cesiumRight = cross(cesium.directionECEF, cesium.upECEF);
    const targetECEF = enuDirectionToECEF(target, KJFK);
    const eyeECEF = enuDirectionToECEF(position, KJFK);
    const offset = {
      x: targetECEF.x - eyeECEF.x,
      y: targetECEF.y - eyeECEF.y,
      z: targetECEF.z - eyeECEF.z
    };

    return {
      three: projected.x,
      cesium: dot(cesiumRight, offset),
      // Dot products are preserved by an orthogonal map, reflection or not, so
      // "in front" is one question with one answer in both frames.
      ahead: dot(cesium.directionECEF, offset) > 0 && projected.z < 1
    };
  }

  it("puts the same feature on the same side of the screen, at every azimuth", () => {
    // The acceptance condition for the whole fix. Before it, this disagreed at
    // every azimuth — an exact mirror, invisible from dead astern and maximal
    // at ninety degrees, which is precisely how the defect presented on screen.
    for (let degrees = 0; degrees < 360; degrees += 30) {
      const { three, cesium, ahead } = screenSide((degrees * Math.PI) / 180);
      expect(ahead).toBe(true);
      if (Math.abs(three) < 1e-6) continue;
      expect(Math.sign(three)).toBe(Math.sign(cesium));
    }
  });

  it("agrees about screen-up and about depth, which narrows it to one axis", () => {
    // Only the horizontal axis is reflected. Establishing that is what makes
    // "one sign flip somewhere" the shape of the fix, rather than a general
    // orientation mess.
    const azimuth = 0.7;
    const forward = new THREE.Vector3(Math.sin(azimuth), -0.15, Math.cos(azimuth)).normalize();
    const position = forward.clone().multiplyScalar(-500);
    const up = new THREE.Vector3(0, 1, 0);
    const feature = new THREE.Vector3(1_000, 400, 1_000);

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 1, 100_000);
    camera.position.copy(position);
    camera.up.copy(up);
    camera.lookAt(position.clone().add(forward));
    camera.updateMatrixWorld();
    const projected = feature.clone().project(camera);

    const cesium = renderLocalCameraToCesium(
      { position, forward, up, fovYRadians: 1, aspect: 16 / 9 },
      { x: 0, y: 0, z: 0 },
      KJFK
    );
    const featureECEF = enuDirectionToECEF(feature, KJFK);
    const eyeECEF = enuDirectionToECEF(position, KJFK);
    const offset = {
      x: featureECEF.x - eyeECEF.x,
      y: featureECEF.y - eyeECEF.y,
      z: featureECEF.z - eyeECEF.z
    };

    // Above the centreline in both …
    expect(Math.sign(projected.y)).toBe(Math.sign(dot(cesium.upECEF, offset)));
    // … and in front of the camera in both.
    expect(dot(cesium.directionECEF, offset)).toBeGreaterThan(0);
    expect(projected.z).toBeLessThan(1);
  });
});

/**
 * The whole chain, end to end: fly a heading and end up where it points.
 *
 * Every test above checks one link — the basis, the determinant, the body
 * frame, the two screen projections. This checks that they compose. It is the
 * property a player would notice immediately if the migration had inverted a
 * sign somewhere, and the one that no single-unit test can see: spawn on a
 * compass heading, fly forward, and confirm the *geodetic* position moves the
 * way the compass says it should.
 */
describe("flying a heading takes you that way on the globe", () => {
  it("moves east on 090 and north on 000, through the real conversion chain", () => {
    const spec = getAircraftById("f-22-raptor");
    const config: FlightConfig = {
      law: "assisted",
      envelopeProtection: true,
      infiniteFuel: true,
      crashesEnabled: false
    };
    const neutral: FlightInput = {
      pitch: 0,
      roll: 0,
      yaw: 0,
      turn: 0,
      throttle: 0,
      pitchTrim: 0,
      brake: false,
      afterburner: false,
      directLaw: false
    };

    const flyHeading = (headingDegrees: number) => {
      const origin = new FloatingOrigin();
      origin.rebase(geodeticToECEF(KJFK));
      const heading = (headingDegrees * Math.PI) / 180;
      const state = createFlightState(spec, new THREE.Vector3(0, 6_000, 0), heading);
      state.landed = false;
      state.gearDown = false;
      state.throttle = 0.8;
      state.pilotThrottle = 0.8;
      // Straight down the nose, whichever way the nose is pointing.
      state.velocity
        .set(BODY_FORWARD.x, BODY_FORWARD.y, BODY_FORWARD.z)
        .applyQuaternion(state.orientation)
        .multiplyScalar(250);

      const before = origin.renderLocalToGeodetic(state.position);
      const dynamics = new FlightDynamics();
      for (let i = 0; i < 300; i += 1) {
        dynamics.update(state, spec, neutral, config, new THREE.Vector3(), -10_000, 1 / 60);
      }
      const after = origin.renderLocalToGeodetic(state.position);
      return {
        deltaLat: after.latitude - before.latitude,
        deltaLon: after.longitude - before.longitude
      };
    };

    const east = flyHeading(90);
    expect(east.deltaLon).toBeGreaterThan(0.005);
    expect(Math.abs(east.deltaLat)).toBeLessThan(Math.abs(east.deltaLon) * 0.2);

    const north = flyHeading(0);
    expect(north.deltaLat).toBeGreaterThan(0.005);
    expect(Math.abs(north.deltaLon)).toBeLessThan(Math.abs(north.deltaLat) * 0.2);

    const west = flyHeading(270);
    expect(west.deltaLon).toBeLessThan(-0.005);

    const south = flyHeading(180);
    expect(south.deltaLat).toBeLessThan(-0.005);
  });
});
