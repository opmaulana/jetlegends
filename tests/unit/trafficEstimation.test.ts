import { describe, expect, it } from "vitest";
import type { TrafficStateVector } from "../../src/traffic/TrafficProvider";
import { TrafficSystem, blendSecondsFor } from "../../src/traffic/TrafficSystem";
import { TrafficTrack, confidenceFor } from "../../src/traffic/TrafficTrack";
import { estimateState } from "../../src/traffic/TrafficTrackEstimator";
import {
  classifyPhase,
  isAirborneTraffic,
  type AirportReference
} from "../../src/traffic/TrafficRouteIntent";

/**
 * Live traffic as a continuous estimated track, constrained by observations.
 *
 * The defect these pin down is the one that makes network traffic read as
 * markers rather than aeroplanes: a snapshot arrives, the aircraft jumps to it,
 * and between snapshots it flies a straight line regardless of what it was
 * actually doing. An airliner in a turn is the case where that is both most
 * common and most obviously wrong.
 */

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
    timestamp: 0,
    ...overrides
  };
}

/** A system that never polls; the tests drive `ingest` themselves. */
function quietSystem(options = {}) {
  return new TrafficSystem(
    {
      name: "fake",
      minimumIntervalSeconds: 1,
      fetchStates: () => Promise.resolve([])
    },
    { pollIntervalSeconds: 100_000, ...options }
  );
}

/**
 * Advance `seconds` of simulated time in fixed `dt` steps.
 *
 * The frame count is computed rather than accumulated, so that comparing two
 * frame rates compares the estimator and not the rounding behaviour of
 * `elapsed += dt` — which at 1/30 vs 1/240 differs by a whole frame and shows
 * up as a metre of position difference that has nothing to do with the code
 * under test.
 */
function run(system: TrafficSystem, seconds: number, dt = 1 / 60): void {
  const frames = Math.round(seconds / dt);
  for (let frame = 0; frame < frames; frame += 1) {
    system.update(dt, 40.64, -73.78, null);
  }
}

describe("a turn is carried through the gaps between observations", () => {
  it("keeps turning rather than flying off on the last reported track", () => {
    // 081° → 085° → 090° → 095° is not four facts about a straight-flying
    // aeroplane. It is one fact: it is turning right, and it will still be
    // turning right when the next snapshot arrives ten seconds from now.
    const system = quietSystem();
    const headings = [81, 85, 90, 95];
    headings.forEach((headingDeg, index) => {
      system.ingest(
        [sample({ headingDeg, timestamp: index * 10 })],
        40.64,
        -73.78,
        index * 10
      );
    });

    run(system, 10);

    // Still turning right, past the last heading it was ever told about.
    expect(system.collect()[0].headingDeg).toBeGreaterThan(95.5);
    expect(system.collect()[0].turnRateRadPerSec).toBeGreaterThan(0);
  });

  it("does not invent a turn for an aircraft tracking straight", () => {
    const system = quietSystem();
    for (let index = 0; index < 4; index += 1) {
      system.ingest(
        [sample({ headingDeg: 90, timestamp: index * 10 })],
        40.64,
        -73.78,
        index * 10
      );
    }

    run(system, 10);

    expect(system.collect()[0].turnRateRadPerSec).toBe(0);
    expect(system.collect()[0].headingDeg).toBeCloseTo(90, 3);
  });

  it("treats a track that wobbles both ways as noise, not a manoeuvre", () => {
    // Reported track is quantised. Two pairs disagreeing about which way the
    // aircraft is going is the field's own resolution, not a reversal.
    const track = new TrafficTrack();
    [90, 92, 90, 92].forEach((headingDeg, index) => {
      track.push(sample({ headingDeg, timestamp: index * 10 }));
    });
    expect(track.derive().turnEstablished).toBe(false);
  });

  it("refuses to differentiate an impossible turn rate", () => {
    // A 180° change in ten seconds is a corrupt sample or a reused identity.
    const track = new TrafficTrack();
    track.push(sample({ headingDeg: 0, timestamp: 0 }));
    track.push(sample({ headingDeg: 180, timestamp: 10 }));
    expect(track.derive().turnEstablished).toBe(false);
  });

  it("does not extrapolate a turn indefinitely", () => {
    // An aircraft rolls out, and nothing in the feed says when. Predicting a
    // full circle from four samples of a 90° turn is worse than not curving.
    const derived = { ...new TrafficTrack().derive(), turnRateRadPerSec: 0.02, turnEstablished: true };
    const short = estimateState(sample(), derived, 10);
    const long = estimateState(sample(), derived, 300);
    const shortSweep = short.headingDeg - 90;
    const longSweep = long.headingDeg - 90;
    // Thirty times the duration must not produce thirty times the sweep.
    expect(longSweep).toBeLessThan(shortSweep * 30);
  });

  it("agrees with the straight-line limit as the turn rate vanishes", () => {
    const straight = estimateState(sample(), new TrafficTrack().derive(), 10);
    const barelyTurning = estimateState(
      sample(),
      { ...new TrafficTrack().derive(), turnRateRadPerSec: 1e-9, turnEstablished: true },
      10
    );
    expect(barelyTurning.latitudeDeg).toBeCloseTo(straight.latitudeDeg, 9);
    expect(barelyTurning.longitudeDeg).toBeCloseTo(straight.longitudeDeg, 9);
  });
});

describe("corrections are sized to how wrong the prediction was", () => {
  it("absorbs a small error gently and a large one firmly", () => {
    expect(blendSecondsFor(50)).toBeGreaterThan(blendSecondsFor(1_500));
    expect(blendSecondsFor(1_500)).toBeGreaterThan(0);
  });

  it("snaps rather than sliding an aircraft across the map", () => {
    // Past a certain size this is not a prediction error — it is an identity
    // being reused. Gliding onto it would drag an airliner visibly sideways.
    expect(blendSecondsFor(200_000)).toBe(0);
  });

  it("never slides backwards or overshoots while absorbing a correction", () => {
    const system = quietSystem();
    system.ingest([sample({ timestamp: 0 })], 40.64, -73.78, 0);
    run(system, 10);

    // A fresh sample placing the aircraft slightly ahead of the prediction.
    const before = system.collect()[0].longitudeDeg;
    system.ingest([sample({ timestamp: 10, longitudeDeg: -73.75 })], 40.64, -73.78, 10);

    let previous = before;
    for (let frame = 0; frame < 300; frame += 1) {
      system.update(1 / 60, 40.64, -73.78, null);
      const current = system.collect()[0].longitudeDeg;
      // Eastbound throughout: the correction must never reverse the aircraft.
      expect(current).toBeGreaterThanOrEqual(previous - 1e-9);
      previous = current;
    }
  });
});

describe("confidence degrades in bands rather than flipping", () => {
  it("reads as predicted, not broken, through a normal provider gap", () => {
    expect(confidenceFor(0)).toBe("fresh");
    expect(confidenceFor(15)).toBe("predicted");
    expect(confidenceFor(30)).toBe("degraded");
    expect(confidenceFor(50)).toBe("stale");
    expect(confidenceFor(120)).toBe("remove");
  });

  it("keeps flying while it degrades", () => {
    const system = quietSystem();
    system.ingest([sample({ timestamp: 0 })], 40.64, -73.78, 0);
    const start = system.collect()[0].longitudeDeg;
    run(system, 30);
    const view = system.collect()[0];
    expect(view.confidenceState).toBe("degraded");
    // Degraded is not frozen.
    expect(view.longitudeDeg).toBeGreaterThan(start);
  });
});

describe("the airborne layer carries aircraft that are actually flying", () => {
  it("suppresses parked and taxiing aeroplanes", () => {
    expect(isAirborneTraffic(sample({ onGround: true, groundSpeedMps: 0 }))).toBe(false);
    expect(isAirborneTraffic(sample({ onGround: true, groundSpeedMps: 8 }))).toBe(false);
  });

  it("keeps a departure from the moment it rotates", () => {
    // Still flagged on-ground by the feed, but doing 97 kt. A real departure
    // must become visible as it rotates, not pop in a hundred feet up.
    expect(isAirborneTraffic(sample({ onGround: true, groundSpeedMps: 55 }))).toBe(true);
  });

  it("rejects an airborne contact that reports a stationary speed", () => {
    expect(isAirborneTraffic(sample({ onGround: false, groundSpeedMps: 2 }))).toBe(false);
  });

  it("still tracks suppressed ground traffic so it can become visible later", () => {
    const system = quietSystem();
    system.ingest(
      [sample({ onGround: true, groundSpeedMps: 0, altitudeMeters: 4 })],
      40.64,
      -73.78,
      0
    );
    system.update(1 / 60, 40.64, -73.78, null);
    expect(system.entityCount).toBe(1);
    expect(system.collect()[0].suppressed).toBe(true);
  });
});

describe("phase is inferred; routes are not invented", () => {
  const jfk: AirportReference[] = [
    { icao: "KJFK", latitudeDeg: 40.64, longitudeDeg: -73.78, elevationMeters: 4 }
  ];

  it("calls a climb near a field a departure, with graded confidence", () => {
    const estimate = classifyPhase(
      sample({ altitudeMeters: 900, verticalRateMps: 12 }),
      jfk
    );
    expect(estimate.phase).toBe("departure");
    expect(estimate.confidence).toBeLessThan(1);
    expect(estimate.nearestAirport?.icao).toBe("KJFK");
  });

  it("calls a descent near a field an approach", () => {
    expect(classifyPhase(sample({ altitudeMeters: 800, verticalRateMps: -8 }), jfk).phase)
      .toBe("approach");
  });

  it("treats an aircraft overflying a field at altitude as cruise", () => {
    expect(classifyPhase(sample({ altitudeMeters: 11_000, verticalRateMps: 0 }), jfk).phase)
      .toBe("cruise");
  });

  it("admits it does not know rather than guessing", () => {
    const noAltitude = classifyPhase(sample({ altitudeReported: false }), jfk);
    expect(noAltitude.phase).toBe("unknown");
    expect(noAltitude.confidence).toBe(0);

    const noRate = classifyPhase(
      sample({ altitudeMeters: 2_000, verticalRateReported: false }),
      []
    );
    expect(noRate.phase).toBe("unknown");
  });

  it("reports no route at all when no route provider supplied one", () => {
    // OpenSky state vectors do not carry routes. Claiming "JFK → LAX" from a
    // climb-out over Long Island is a fabrication the player can check.
    const system = quietSystem();
    system.ingest([sample()], 40.64, -73.78, 0);
    expect(system.collect()[0].route).toBeNull();
  });

  it("uses a route provider's answer when one genuinely exists", () => {
    const system = quietSystem({
      routeProvider: {
        name: "test-flightplans",
        routeFor: (id: string) =>
          id === "abc123"
            ? { id, originIcao: "KJFK", destinationIcao: "KLAX", source: "test-flightplans" }
            : null
      }
    });
    system.ingest([sample()], 40.64, -73.78, 0);
    expect(system.collect()[0].route).toMatchObject({
      originIcao: "KJFK",
      destinationIcao: "KLAX"
    });
  });
});

describe("estimation does not depend on the frame rate it is sampled at", () => {
  it("puts a turning aircraft in the same place at 30, 60, 120 and 240 FPS", () => {
    const positions = [30, 60, 120, 240].map((fps) => {
      const system = quietSystem();
      [81, 85, 90, 95].forEach((headingDeg, index) => {
        system.ingest(
          [sample({ headingDeg, timestamp: index * 10 })],
          40.64,
          -73.78,
          index * 10
        );
      });
      run(system, 10, 1 / fps);
      const view = system.collect()[0];
      return { lat: view.latitudeDeg, lon: view.longitudeDeg };
    });

    for (const position of positions) {
      expect(position.lat).toBeCloseTo(positions[0].lat, 6);
      expect(position.lon).toBeCloseTo(positions[0].lon, 6);
    }
  });
});
