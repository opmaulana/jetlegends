import { describe, expect, it } from "vitest";
import { parseOpenSkyStates, type TrafficProvider, type TrafficStateVector } from "../../src/traffic/TrafficProvider";
import {
  TrafficSystem,
  deadReckon,
  runwayConflict,
  type RunwayCorridor
} from "../../src/traffic/TrafficSystem";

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

/** A provider the tests fully control. */
class FakeProvider implements TrafficProvider {
  readonly name = "fake";
  readonly minimumIntervalSeconds = 1;
  fetchCount = 0;
  fail = false;
  response: TrafficStateVector[] = [];

  fetchStates(): Promise<TrafficStateVector[]> {
    this.fetchCount += 1;
    return this.fail
      ? Promise.reject(new Error("provider down"))
      : Promise.resolve(this.response);
  }
}

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("OpenSky response parsing", () => {
  it("extracts usable vectors and tolerates the format's pervasive nulls", () => {
    const body = {
      time: 1_000,
      states: [
        ["abc123", "UAL123  ", "US", null, 999, -73.7, 40.6, 3000, false, 210, 88, -2, null, 3100, null, false, 0],
        ["noposition", "GHOST", "US", null, null, null, null, null, false, null, null, null, null, null, null, false, 0],
        ["defG55", null, "DE", null, 999, 13.4, 52.5, null, true, 4, 270, null, null, null, null, false, 0]
      ]
    };
    const vectors = parseOpenSkyStates(body, 0);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toMatchObject({
      id: "abc123",
      callsign: "UAL123",
      latitudeDeg: 40.6,
      longitudeDeg: -73.7,
      altitudeMeters: 3100,
      headingDeg: 88,
      groundSpeedMps: 210
    });
    // Missing kinematics become conservative zeros, not dropped aircraft.
    expect(vectors[1]).toMatchObject({ id: "defG55", altitudeMeters: 0, onGround: true });
  });

  it("returns nothing for downtime bodies instead of throwing", () => {
    expect(parseOpenSkyStates(null, 0)).toEqual([]);
    expect(parseOpenSkyStates({ states: null }, 0)).toEqual([]);
    expect(parseOpenSkyStates("rate limited", 0)).toEqual([]);
  });
});

describe("dead reckoning and interpolation", () => {
  it("advances an aircraft along its reported track", () => {
    const eastbound = deadReckon(sample({ headingDeg: 90, groundSpeedMps: 100 }), 10);
    expect(eastbound.longitudeDeg).toBeGreaterThan(-73.78);
    expect(eastbound.latitudeDeg).toBeCloseTo(40.64, 4);

    const climbing = deadReckon(sample({ verticalRateMps: 10 }), 10);
    expect(climbing.altitudeMeters).toBeCloseTo(3_100, 0);
  });

  it("holds grounded aircraft in place", () => {
    const parked = deadReckon(sample({ onGround: true, groundSpeedMps: 0 }), 60);
    expect(parked.latitudeDeg).toBe(40.64);
    expect(parked.longitudeDeg).toBe(-73.78);
  });

  it("never teleports between network samples", async () => {
    const provider = new FakeProvider();
    const system = new TrafficSystem(provider, { pollIntervalSeconds: 1000 });
    system.ingest([sample()], 40.64, -73.78);

    // Fly the prediction forward for six seconds of frames.
    for (let frame = 0; frame < 360; frame += 1) system.update(1 / 60, 40.64, -73.78, null);
    const before = system.collect()[0];

    // A new sample arrives well off the predicted track (as real ones do).
    system.ingest([sample({ latitudeDeg: 40.7, longitudeDeg: -73.7 })], 40.64, -73.78);
    let largestStep = 0;
    let previousLat = before.latitudeDeg;
    let previousLon = before.longitudeDeg;
    for (let frame = 0; frame < 360; frame += 1) {
      system.update(1 / 60, 40.64, -73.78, null);
      const view = system.collect()[0];
      const step = Math.hypot(view.latitudeDeg - previousLat, view.longitudeDeg - previousLon);
      largestStep = Math.max(largestStep, step);
      previousLat = view.latitudeDeg;
      previousLon = view.longitudeDeg;
    }
    // Convergence happens, smoothly: no single frame jumps a large fraction of
    // the correction.
    const view = system.collect()[0];
    expect(view.latitudeDeg).toBeGreaterThan(40.69);
    expect(largestStep).toBeLessThan(0.002);
  });
});

describe("provider failure handling", () => {
  it("backs off exponentially while the provider is down and recovers after", async () => {
    const provider = new FakeProvider();
    provider.fail = true;
    const system = new TrafficSystem(provider, { pollIntervalSeconds: 10 });

    system.update(11, 40, -73, null);
    await flushMicrotasks();
    expect(provider.fetchCount).toBe(1);
    expect(system.failureCount).toBe(1);

    // The next attempt now needs double the interval.
    system.update(11, 40, -73, null);
    await flushMicrotasks();
    expect(provider.fetchCount).toBe(1);
    system.update(11, 40, -73, null);
    await flushMicrotasks();
    expect(provider.fetchCount).toBe(2);
    expect(system.failureCount).toBe(2);

    // Recovery resets the cadence.
    provider.fail = false;
    provider.response = [sample()];
    system.update(45, 40, -73, null);
    await flushMicrotasks();
    expect(system.failureCount).toBe(0);
    expect(system.entityCount).toBe(1);
  });
});

describe("player runway exclusivity", () => {
  const corridor: RunwayCorridor = {
    latitudeDeg: 40.64,
    longitudeDeg: -73.78,
    headingDeg: 90,
    lengthMeters: 3_000,
    elevationMeters: 4
  };

  it("flags traffic sitting on or crossing the strip", () => {
    // On the runway midpoint (about 1.5 km east of the threshold).
    expect(
      runwayConflict(
        { latitudeDeg: 40.64, longitudeDeg: -73.7622, altitudeMeters: 10 },
        true,
        corridor
      )
    ).toBe(true);
    // Short final, low over the extended centreline.
    expect(
      runwayConflict(
        { latitudeDeg: 40.64, longitudeDeg: -73.795, altitudeMeters: 150 },
        false,
        corridor
      )
    ).toBe(true);
  });

  it("leaves airborne traffic elsewhere in the sky alone", () => {
    // Overflying the field at cruise.
    expect(
      runwayConflict(
        { latitudeDeg: 40.64, longitudeDeg: -73.7622, altitudeMeters: 9_000 },
        false,
        corridor
      )
    ).toBe(false);
    // Lateral offset well clear of the strip.
    expect(
      runwayConflict(
        { latitudeDeg: 40.68, longitudeDeg: -73.7622, altitudeMeters: 100 },
        false,
        corridor
      )
    ).toBe(false);
  });

  it("suppresses conflicting entities only while the player is operating", () => {
    const provider = new FakeProvider();
    const system = new TrafficSystem(provider, { pollIntervalSeconds: 1000 });
    // Deliberately an *airborne* conflict — an aircraft on short final over the
    // strip — rather than one parked on it. Ground traffic is now suppressed
    // unconditionally by the airborne layer (see `isAirborneTraffic`), so a
    // parked aeroplane would stay hidden after the corridor cleared and this
    // test would be measuring ground filtering instead of the runway
    // exclusivity rule it exists to pin down.
    system.ingest(
      [sample({
        latitudeDeg: 40.64,
        longitudeDeg: -73.7622,
        altitudeMeters: 100,
        onGround: false,
        groundSpeedMps: 70
      })],
      40.64,
      -73.78
    );

    system.update(1 / 60, 40.64, -73.78, corridor);
    expect(system.collect()[0].suppressed).toBe(true);

    // The player climbs away: the same aircraft is traffic again.
    system.update(1 / 60, 40.64, -73.78, null);
    expect(system.collect()[0].suppressed).toBe(false);
  });
});

describe("population bounds", () => {
  it("caps tracked aircraft to the nearest N and expires stale ones", () => {
    const provider = new FakeProvider();
    const system = new TrafficSystem(provider, { pollIntervalSeconds: 1000, maxEntities: 8 });
    const crowd: TrafficStateVector[] = [];
    for (let index = 0; index < 30; index += 1) {
      crowd.push(sample({ id: `ac${index}`, latitudeDeg: 40 + index * 0.1 }));
    }
    system.ingest(crowd, 40, -73.78);
    expect(system.entityCount).toBe(8);

    // No further sightings: everything ages out.
    for (let frame = 0; frame < 70; frame += 1) system.update(1, 40, -73.78, null);
    expect(system.entityCount).toBe(0);
  });
});
