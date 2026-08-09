import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  HeadingRateTracker,
  trafficAttitude
} from "../../src/traffic/TrafficAttitude";
import {
  TrafficMetadataResolver,
  classifyAircraft
} from "../../src/traffic/TrafficMetadataResolver";
import {
  detailForDistance,
  lifeSizeScale,
  TRAFFIC_ASSETS
} from "../../src/traffic/TrafficAssetLibrary";

const DT = 1 / 60;

describe("inferred traffic attitude", () => {
  it("pitches up in a climb and down in a descent", () => {
    const climbing = trafficAttitude(130, 12, 0, false);
    const descending = trafficAttitude(130, -12, 0, false);
    expect(climbing.pitch).toBeGreaterThan(0);
    expect(descending.pitch).toBeLessThan(0);
    // A 12 m/s climb at 130 m/s is a ~5.3° path; the nose sits a little above it.
    expect(THREE.MathUtils.radToDeg(climbing.pitch)).toBeGreaterThan(5);
    expect(THREE.MathUtils.radToDeg(climbing.pitch)).toBeLessThan(10);
  });

  it("banks into a turn, by the coordinated-turn geometry", () => {
    // A rate-one turn is 3°/s. At 130 m/s that is a bit under 40° of bank …
    const rateOne = (3 * Math.PI) / 180;
    const right = trafficAttitude(130, 0, rateOne, false);
    const left = trafficAttitude(130, 0, -rateOne, false);
    expect(right.bank).toBeGreaterThan(0);
    expect(left.bank).toBeLessThan(0);
    // … which the 35° ceiling clips, as it should for an airliner.
    expect(THREE.MathUtils.radToDeg(right.bank)).toBeGreaterThan(25);
    expect(THREE.MathUtils.radToDeg(right.bank)).toBeLessThanOrEqual(35.01);
  });

  it("banks harder for the same turn rate at higher speed", () => {
    const rate = (2 * Math.PI) / 180;
    const slow = trafficAttitude(80, 0, rate, false);
    const fast = trafficAttitude(160, 0, rate, false);
    expect(fast.bank).toBeGreaterThan(slow.bank);
  });

  it("keeps taxiing aircraft flat on their gear", () => {
    // A curving taxiway is a real heading change and has nothing to do with
    // bank. Applying the turn relation there rolls parked traffic onto a wingtip.
    const taxiing = trafficAttitude(8, 0, 0.4, true);
    expect(taxiing.bank).toBe(0);
    expect(taxiing.pitch).toBe(0);
  });

  it("ignores the jitter in a straight-and-level report", () => {
    const straight = trafficAttitude(240, 0, 0.0002, false);
    expect(straight.bank).toBe(0);
  });

  it("never exceeds an airliner's bank or pitch", () => {
    const violent = trafficAttitude(300, 400, 3, false);
    expect(Math.abs(violent.bank)).toBeLessThanOrEqual(0.61);
    expect(Math.abs(violent.pitch)).toBeLessThanOrEqual(0.35);
  });
});

describe("heading rate tracking", () => {
  it("does not spin the aircraft round when the track crosses north", () => {
    const tracker = new HeadingRateTracker();
    tracker.update(359, DT);
    tracker.update(1, DT);
    // Shortest way round: a 2° change, not a 358° one. Without the wrap this
    // reads as a full-deflection roll in the wrong direction every time an
    // aircraft tracks through north.
    expect(Math.abs(tracker.turnRate)).toBeLessThan(1);
    expect(tracker.turnRate).toBeGreaterThan(0);
  });

  it("converges on a steady turn rate", () => {
    const tracker = new HeadingRateTracker();
    let heading = 0;
    // Three degrees a second, held.
    for (let i = 0; i < 60 * 20; i += 1) {
      heading = (heading + 3 * DT) % 360;
      tracker.update(heading, DT);
    }
    expect(THREE.MathUtils.radToDeg(tracker.turnRate)).toBeCloseTo(3, 0);
  });

  it("smooths a quantised report rather than snapping", () => {
    const tracker = new HeadingRateTracker();
    tracker.update(90, DT);
    // Reported track jumps a whole degree at once, as a quantised feed does.
    tracker.update(91, DT);
    const afterJump = Math.abs(tracker.turnRate);
    // The instantaneous rate would be 60°/s; the smoothed one is far lower.
    expect(THREE.MathUtils.radToDeg(afterJump)).toBeLessThan(10);
  });
});

describe("aircraft classification", () => {
  it("routes the three families from the manufacturer", () => {
    expect(classifyAircraft("Boeing")).toBe("boeing");
    expect(classifyAircraft("AIRBUS INDUSTRIE")).toBe("airbus");
    expect(classifyAircraft("Cessna")).toBe("private");
  });

  it("falls back to the type designator when the manufacturer is missing", () => {
    expect(classifyAircraft(null, "B738")).toBe("boeing");
    expect(classifyAircraft(null, "A320")).toBe("airbus");
    expect(classifyAircraft(null, "GLF6")).toBe("private");
  });

  it("sends anything unknown to the private jet", () => {
    expect(classifyAircraft(null)).toBe("private");
    expect(classifyAircraft(undefined, "")).toBe("private");
  });
});

describe("metadata resolution", () => {
  it("answers immediately and resolves in the background", async () => {
    const lookup = vi.fn(async (icao24: string) => ({
      icao24,
      manufacturer: "Boeing",
      model: "B77W",
      operator: "Test Air",
      registration: "N1234X"
    }));
    const resolver = new TrafficMetadataResolver(lookup);

    // First call never blocks the frame.
    expect(resolver.resolve("abc123").category).toBe("private");
    await vi.waitFor(() => expect(resolver.size).toBe(1));
    expect(resolver.resolve("abc123").category).toBe("boeing");
  });

  it("never looks the same airframe up twice", async () => {
    const lookup = vi.fn(async () => null);
    const resolver = new TrafficMetadataResolver(lookup);
    for (let i = 0; i < 50; i += 1) resolver.resolve("dupe");
    await vi.waitFor(() => expect(resolver.size).toBe(1));
    resolver.resolve("dupe");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("caches a failed lookup rather than retrying it every frame", async () => {
    const lookup = vi.fn(async () => {
      throw new Error("registry down");
    });
    const resolver = new TrafficMetadataResolver(lookup);
    resolver.resolve("gone");
    await vi.waitFor(() => expect(resolver.size).toBe(1));
    resolver.resolve("gone");
    resolver.resolve("gone");
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe("level of detail", () => {
  it("shows the real model only where its shape can be perceived", () => {
    expect(detailForDistance(500)).toBe("full");
    expect(detailForDistance(4_900)).toBe("full");
    expect(detailForDistance(12_000)).toBe("simple");
    expect(detailForDistance(40_000)).toBe("impostor");
  });

  it("normalises a model of any authored scale to life size", () => {
    // A model authored at ten times life size, as source assets often are.
    const oversized = new THREE.Mesh(new THREE.BoxGeometry(358, 30, 300));
    const scale = lifeSizeScale(oversized, TRAFFIC_ASSETS.airbus.wingspanMeters);
    const box = new THREE.Box3().setFromObject(oversized);
    const span = Math.max(box.getSize(new THREE.Vector3()).x, box.getSize(new THREE.Vector3()).z);
    expect(span * scale).toBeCloseTo(TRAFFIC_ASSETS.airbus.wingspanMeters, 3);
  });

  it("survives a degenerate model without dividing by zero", () => {
    const empty = new THREE.Object3D();
    expect(Number.isFinite(lifeSizeScale(empty, 35))).toBe(true);
  });
});

describe("posing traffic in the world", () => {
  /**
   * Render-local space is a local ENU tangent frame: east on +X, **up on +Y**,
   * north on +Z. These pin the two mistakes that put live aircraft on their
   * tails over the runway.
   */
  const project = (
    geo: { latitude: number; longitude: number; altitude: number },
    target: THREE.Vector3
  ): THREE.Vector3 => {
    // A flat-Earth stand-in, exact enough over an airport.
    const METERS_PER_DEG = 111_320;
    return target.set(
      (geo.longitude - -73.78) * METERS_PER_DEG * Math.cos((40.64 * Math.PI) / 180),
      geo.altitude,
      (geo.latitude - 40.64) * METERS_PER_DEG
    );
  };

  function poseOf(headingDeg: number, pitch = 0, bank = 0): THREE.Object3D {
    // Mirrors TrafficAircraftLayer.pose.
    const position = project(
      { latitude: 40.64, longitude: -73.78, altitude: 100 },
      new THREE.Vector3()
    );
    const headingRad = (headingDeg * Math.PI) / 180;
    const ahead = project(
      {
        latitude: 40.64 + (Math.cos(headingRad) * 500) / 111_320,
        longitude:
          -73.78
          + (Math.sin(headingRad) * 500) / (111_320 * Math.cos((40.64 * Math.PI) / 180)),
        altitude: 100
      },
      new THREE.Vector3()
    );

    const object = new THREE.Object3D();
    object.position.copy(position);
    const matrix = new THREE.Matrix4().lookAt(ahead, position, new THREE.Vector3(0, 1, 0));
    const quaternion = new THREE.Quaternion().setFromRotationMatrix(matrix);
    const pitchAxis = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
    quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(pitchAxis, -pitch));
    const bankAxis = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion);
    quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(bankAxis, -bank));
    object.quaternion.copy(quaternion);
    return object;
  }

  it("keeps aircraft upright rather than standing them on their tails", () => {
    // The bug: "up" was taken as the normalised render-local *position*, which
    // is an offset from the floating origin to the aircraft and is very nearly
    // horizontal. Every contact ended up pointing in an arbitrary direction.
    for (const heading of [0, 45, 90, 180, 270, 359]) {
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(poseOf(heading).quaternion);
      expect(up.y).toBeGreaterThan(0.95);
    }
  });

  it("points the nose along the reported track, not backwards along it", () => {
    // `Matrix4.lookAt` is the camera convention and aims -Z at the target; these
    // models face +Z. North is +Z in this frame.
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(poseOf(0).quaternion);
    expect(forward.z).toBeGreaterThan(0.95);

    const east = new THREE.Vector3(0, 0, 1).applyQuaternion(poseOf(90).quaternion);
    expect(east.x).toBeGreaterThan(0.95);
  });

  it("banks about the aircraft's own axis, keeping the nose on the track", () => {
    const banked = poseOf(0, 0, 0.4);
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(banked.quaternion);
    // Still tracking north …
    expect(forward.z).toBeGreaterThan(0.9);
    // … but the right wing has dropped.
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(banked.quaternion);
    expect(right.y).toBeLessThan(-0.3);
  });

  it("raises the nose in a climb without rolling", () => {
    const climbing = poseOf(0, 0.15, 0);
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(climbing.quaternion);
    expect(forward.y).toBeGreaterThan(0.1);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(climbing.quaternion);
    expect(up.y).toBeGreaterThan(0.95);
  });
});
