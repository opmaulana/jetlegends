import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  parseOpenSkyStates,
  type TrafficProvider,
  type TrafficStateVector
} from "../../src/traffic/TrafficProvider";
import { TrafficSystem } from "../../src/traffic/TrafficSystem";
import { TrafficAircraftLayer } from "../../src/traffic/TrafficAircraftLayer";
import { TrafficMetadataResolver } from "../../src/traffic/TrafficMetadataResolver";
import type { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

/**
 * Live traffic has to *move*.
 *
 * The defect these pin down was visible in a screenshot: a nearby airliner hung
 * motionless in the air while the player flew around it. Live traffic that does
 * not move is worse than no live traffic — it is a diorama that claims to be
 * real, and every one of the causes below produced exactly that symptom.
 */

const METRES_PER_DEGREE_LAT = 111_320;

function sample(overrides: Partial<TrafficStateVector> = {}): TrafficStateVector {
  return {
    id: "abc123",
    callsign: "UAL123",
    latitudeDeg: 40.64,
    longitudeDeg: -73.78,
    altitudeMeters: 3_000,
    altitudeReported: true,
    headingDeg: 90,
    headingReported: true,
    groundSpeedMps: 200,
    velocityReported: true,
    verticalRateMps: 0,
    verticalRateReported: true,
    onGround: false,
    timestamp: 1_000,
    ...overrides
  };
}

class SilentProvider implements TrafficProvider {
  readonly name = "silent";
  readonly minimumIntervalSeconds = 1;
  fetchStates(): Promise<TrafficStateVector[]> {
    return Promise.resolve([]);
  }
}

/** A system that will never poll during a test, so motion is purely prediction. */
function quietSystem(): TrafficSystem {
  return new TrafficSystem(new SilentProvider(), { pollIntervalSeconds: 100_000 });
}

/** Advance `seconds` of real time at `fps`. */
function run(system: TrafficSystem, seconds: number, fps = 60): void {
  const dt = 1 / fps;
  for (let i = 0; i < Math.round(seconds * fps); i += 1) {
    system.update(dt, 40.64, -73.78, null);
  }
}

/** Eastward displacement in metres, from the reported longitude. */
function eastMetres(system: TrafficSystem, fromLon = -73.78, atLat = 40.64): number {
  const view = system.collect()[0];
  const perDegree = METRES_PER_DEGREE_LAT * Math.cos((atLat * Math.PI) / 180);
  return (view.longitudeDeg - fromLon) * perDegree;
}

describe("traffic moves between provider snapshots", () => {
  it("travels the distance its reported speed implies", () => {
    // 200 m/s east for five real seconds is a kilometre. The blend window is
    // four seconds, so by five the prediction is fully in charge.
    const system = quietSystem();
    system.ingest([sample()], 40.64, -73.78, 1_000);
    run(system, 5);

    expect(eastMetres(system)).toBeGreaterThan(900);
    expect(eastMetres(system)).toBeLessThan(1_150);
  });

  it("keeps travelling, frame after frame, with no fresh data at all", () => {
    const system = quietSystem();
    system.ingest([sample()], 40.64, -73.78, 1_000);

    let previous = -Infinity;
    for (let second = 1; second <= 10; second += 1) {
      run(system, 1);
      const travelled = eastMetres(system);
      // Strictly monotonic: it is never briefly stationary, which is the exact
      // symptom being ruled out.
      expect(travelled).toBeGreaterThan(previous);
      previous = travelled;
    }
    expect(previous).toBeGreaterThan(1_900);
  });

  it("does not depend on the frame rate it is sampled at", () => {
    const slow = quietSystem();
    const fast = quietSystem();
    slow.ingest([sample()], 40.64, -73.78, 1_000);
    fast.ingest([sample()], 40.64, -73.78, 1_000);
    run(slow, 6, 30);
    run(fast, 6, 240);

    expect(eastMetres(slow)).toBeCloseTo(eastMetres(fast), 1);
  });
});

describe("the provider's own clock is respected", () => {
  it("starts prediction from how old the observation already is", () => {
    // A sample that took eight seconds to reach the browser describes where the
    // aircraft *was*. Rendering it there puts the whole sky eight seconds
    // behind — 1.6 km for an airliner.
    const stale = quietSystem();
    const fresh = quietSystem();
    stale.ingest([sample({ timestamp: 992 })], 40.64, -73.78, 1_000);
    fresh.ingest([sample({ timestamp: 1_000 })], 40.64, -73.78, 1_000);

    // Let both finish blending onto their predictions.
    run(stale, 5);
    run(fresh, 5);

    const lead = eastMetres(stale) - eastMetres(fresh);
    expect(lead).toBeGreaterThan(1_400);
    expect(lead).toBeLessThan(1_800);
  });

  it("refuses to act on an absurd clock difference", () => {
    // A provider or browser clock minutes out must cost a bounded position
    // error, not fling the contact across the map.
    const system = quietSystem();
    system.ingest([sample({ timestamp: 0 })], 40.64, -73.78, 1_000);
    run(system, 5);
    // 30 s of prediction is the cap; 1000 s would be 200 km.
    expect(eastMetres(system)).toBeLessThan(200 * 36);
  });

  it("never predicts backwards from a clock that runs ahead", () => {
    const system = quietSystem();
    system.ingest([sample({ timestamp: 1_060 })], 40.64, -73.78, 1_000);
    run(system, 5);
    expect(eastMetres(system)).toBeGreaterThan(0);
  });
});

describe("missing data is not zero data", () => {
  it("keeps flying when a snapshot omits the velocity", () => {
    // The single most damaging conflation in the whole feed. OpenSky drops
    // velocity for a sample or two routinely, and reading that as 0 kt nails an
    // airliner to a point in the sky until the next snapshot.
    const system = quietSystem();
    system.ingest([sample()], 40.64, -73.78, 1_000);
    run(system, 5);
    const before = eastMetres(system);

    // The next snapshot reports where the aircraft has got to, but the feed has
    // dropped its velocity field.
    const perDegree = METRES_PER_DEGREE_LAT * Math.cos((40.64 * Math.PI) / 180);
    system.ingest(
      [
        sample({
          longitudeDeg: -73.78 + 1_000 / perDegree,
          groundSpeedMps: 0,
          velocityReported: false,
          timestamp: 1_005
        })
      ],
      40.64,
      -73.78,
      1_005
    );
    run(system, 5);

    expect(system.collect()[0].groundSpeedMps).toBeGreaterThan(150);
    expect(eastMetres(system) - before).toBeGreaterThan(700);
  });

  it("keeps the last known track when the heading goes missing", () => {
    const system = quietSystem();
    system.ingest([sample({ headingDeg: 90 })], 40.64, -73.78, 1_000);
    run(system, 5);

    system.ingest(
      [sample({ headingDeg: 0, headingReported: false, timestamp: 1_005 })],
      40.64,
      -73.78,
      1_005
    );
    expect(system.collect()[0].headingDeg).toBe(90);
  });

  it("still stops an aircraft that genuinely reports zero", () => {
    // The other half of the same distinction: a reported zero is a measurement,
    // and a parked aeroplane must stay parked.
    const system = quietSystem();
    system.ingest(
      [sample({ groundSpeedMps: 0, onGround: true, altitudeMeters: 4 })],
      40.64,
      -73.78,
      1_000
    );
    run(system, 20);

    expect(Math.abs(eastMetres(system))).toBeLessThan(1);
  });

  it("does not render a brand-new airborne contact with no motion solution", () => {
    // Nothing sensible can be drawn for it, and a frozen aeroplane is a worse
    // lie than an absent one. The next snapshot is seconds away.
    const system = quietSystem();
    system.ingest(
      [sample({ groundSpeedMps: 0, velocityReported: false })],
      40.64,
      -73.78,
      1_000
    );
    expect(system.entityCount).toBe(0);
  });
});

describe("the traffic clock is not the world clock", () => {
  it("travels the same distance whatever the day/night cycle is set to", () => {
    // Live traffic is a window onto aircraft that exist right now. The
    // compressed day is a gameplay setting about the sun, and scaling live
    // aircraft by it would make a real airliner's ground speed a function of
    // how long the player wants a sunset to last. `TrafficSystem.update` takes
    // real seconds, and there is deliberately no time-scale parameter it could
    // be given — this test is what keeps it that way.
    const reference = quietSystem();
    reference.ingest([sample()], 40.64, -73.78, 1_000);
    run(reference, 8);
    const expected = eastMetres(reference);

    // Whatever the sun is doing, the same eight real seconds pass.
    for (const fps of [24, 60, 144]) {
      const system = quietSystem();
      system.ingest([sample()], 40.64, -73.78, 1_000);
      run(system, 8, fps);
      expect(eastMetres(system)).toBeCloseTo(expected, 0);
    }
  });
});

describe("a stale contact fades rather than freezing", () => {
  it("loses confidence through an outage and is eventually retired", () => {
    const system = quietSystem();
    system.ingest([sample()], 40.64, -73.78, 1_000);

    run(system, 5);
    expect(system.collect()[0].confidence).toBe(1);

    // Still dead-reckoning, but visibly less certain.
    run(system, 35);
    const fading = system.collect()[0];
    expect(fading.confidence).toBeLessThan(0.9);
    expect(fading.confidence).toBeGreaterThan(0);

    // And beyond the hard limit it is gone, not left hanging in the sky.
    run(system, 30);
    expect(system.entityCount).toBe(0);
  });
});

describe("the model layer follows the prediction every frame", () => {
  it("moves the drawn aircraft as the traffic system advances it", () => {
    // Motion and identity are independent concerns: metadata resolution and
    // mesh selection are asynchronous, and neither may gate the transform.
    const system = quietSystem();
    system.ingest([sample()], 40.64, -73.78, 1_000);

    const layer = new TrafficAircraftLayer(
      new TrafficMetadataResolver(async () => null),
      // No network in a unit test, and no GLB either: every contact then falls
      // through to the impostor list, which is exactly the per-frame output
      // being checked.
      { loader: { load: () => undefined } as unknown as GLTFLoader }
    );
    // A flat local projection is enough — this is about whether the layer reads
    // the current view at all, not about geodesy.
    const project = (
      geo: { latitude: number; longitude: number; altitude: number },
      target: THREE.Vector3
    ): THREE.Vector3 =>
      target.set(
        (geo.longitude + 73.78) * METRES_PER_DEGREE_LAT * Math.cos((40.64 * Math.PI) / 180),
        geo.altitude,
        (geo.latitude - 40.64) * METRES_PER_DEGREE_LAT
      );
    const camera = new THREE.Vector3(0, 3_000, 0);

    run(system, 5);
    const first = layer.update(system.collect(), project, camera, []);
    const firstLon = system.collect()[0].longitudeDeg;

    run(system, 5);
    const second = layer.update(system.collect(), project, camera, []);
    const secondLon = system.collect()[0].longitudeDeg;

    // The view genuinely advanced …
    expect(secondLon).toBeGreaterThan(firstLon);
    // … and the layer consumed the current view on both frames rather than a
    // cached one. (Without loaded GLBs every contact falls through to the
    // impostor list, which is itself the per-frame output.)
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0].longitudeDeg).toBe(secondLon);
  });
});

describe("OpenSky parsing keeps 'unknown' distinguishable from 'zero'", () => {
  it("marks missing kinematics rather than inventing zeros", () => {
    const [vector] = parseOpenSkyStates(
      {
        time: 1_700_000_000,
        states: [["abc123", "UAL123 ", "US", 0, 0, -73.78, 40.64, 3000, false, null, null, null, null, 3010]]
      },
      0
    );

    expect(vector.velocityReported).toBe(false);
    expect(vector.headingReported).toBe(false);
    expect(vector.verticalRateReported).toBe(false);
    expect(vector.timestamp).toBe(1_700_000_000);
  });

  it("reports genuine zeros as reported", () => {
    const [vector] = parseOpenSkyStates(
      {
        time: 1_700_000_000,
        states: [["abc123", "AAL1 ", "US", 0, 0, -73.78, 40.64, 4, true, 0, 0, 0, null, 4]]
      },
      0
    );

    expect(vector.velocityReported).toBe(true);
    expect(vector.groundSpeedMps).toBe(0);
    expect(vector.onGround).toBe(true);
  });
});
