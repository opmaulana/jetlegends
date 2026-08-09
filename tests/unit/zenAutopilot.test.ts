import { describe, expect, it } from "vitest";
import { nearestCatalogPlace, type AirportCatalogEntry } from "../../src/data/AirportCatalog";
import { signedHeadingError, ZenAutopilot } from "../../src/game/ZenAutopilot";
import { parseCoordinateTarget } from "../../src/ui/ZenFlightSearch";
import { greatCircleRoute } from "../../src/ui/RegionalTerrainMap";

function telemetry(overrides: Partial<Parameters<ZenAutopilot["update"]>[0]> = {}) {
  return {
    mode: "airport" as const,
    dt: 1 / 60,
    speed: 0,
    takeoffSpeed: 80,
    throttle: 0,
    landed: true,
    altitudeAGL: 0,
    verticalSpeed: 0,
    headingDeg: 350,
    bearingDeg: 10,
    runwayHeadingDeg: 10,
    distanceMeters: 1_000_000,
    rollDeg: 0,
    mach: 0.4,
    ...overrides
  };
}


/**
 * Fly the opening supersonic pass out.
 *
 * Zen now starts every display with a low, fast run down the departure
 * heading, so anything testing the phases after it has to get through the
 * opener first — exactly as a real flight does.
 */
function completeFlyby(autopilot: ZenAutopilot, overrides = {}) {
  for (let frame = 0; frame < 60 * 8; frame += 1) {
    autopilot.update(telemetry({
      landed: false,
      altitudeAGL: 320,
      speed: 380,
      mach: 1.15,
      throttle: 1,
      ...overrides
    }));
  }
}

describe("ZenAutopilot", () => {
  it("uses the shortest wrapped heading correction", () => {
    expect(signedHeadingError(10, 350)).toBe(20);
    expect(signedHeadingError(350, 10)).toBe(-20);
  });

  it("tracks the runway centreline through the ground roll", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(1_000_000, 33, -118);

    // Already aligned: no correction to make, and no rotation demand yet.
    const aligned = autopilot.update(telemetry({ headingDeg: 10, runwayHeadingDeg: 10 }));
    expect(aligned.phase).toBe("takeoff");
    expect(aligned.input.roll).toBe(0);
    expect(aligned.input.yaw).toBe(0);
    expect(aligned.input.pitch).toBe(0);
    expect(aligned.input.throttle).toBeGreaterThan(0);
    expect(aligned.gearDown).toBe(true);

    // Drifting left of the centreline: steer right, back toward the heading.
    const drifting = autopilot.update(telemetry({ headingDeg: 350, runwayHeadingDeg: 10 }));
    expect(drifting.input.yaw).toBeGreaterThan(0.1);
    // Drifting the other way steers the other way, symmetrically.
    const otherWay = autopilot.update(telemetry({ headingDeg: 30, runwayHeadingDeg: 10 }));
    expect(otherWay.input.yaw).toBeLessThan(-0.1);

    // A wing down on the roll is levelled rather than left there.
    const banked = autopilot.update(telemetry({ headingDeg: 10, runwayHeadingDeg: 10, rollDeg: 8 }));
    expect(banked.input.roll).toBeLessThan(0);
  });

  it("ramps the rotation in rather than stepping the nose up", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(1_000_000, 33, -118);
    const rotateSpeed = 80 * 0.58;

    // Below rotate speed the nose stays down, however long the roll takes.
    expect(autopilot.update(telemetry({ speed: rotateSpeed - 2, throttle: 1 })).input.pitch).toBe(0);

    // Through rotate speed the demand builds progressively.
    const early = autopilot.update(telemetry({ speed: rotateSpeed + 3, throttle: 1 })).input.pitch;
    const mid = autopilot.update(telemetry({ speed: rotateSpeed + 7, throttle: 1 })).input.pitch;
    const full = autopilot.update(telemetry({ speed: rotateSpeed + 14, throttle: 1 })).input.pitch;
    expect(early).toBeGreaterThan(0);
    expect(mid).toBeGreaterThan(early);
    expect(full).toBeGreaterThan(mid);
    expect(full).toBeGreaterThan(0.25);
  });

  it("climbs on the runway heading before turning on course", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(1_000_000, 33, -118);
    autopilot.update(telemetry({ landed: false, altitudeAGL: 40, speed: 120 }));
    completeFlyby(autopilot, { headingDeg: 10, runwayHeadingDeg: 10, bearingDeg: 100 });

    // Just out of the pass, tracking the runway heading, with the route
    // bearing 90° off. The aircraft must not roll into the route intercept
    // off. The aircraft must not roll into the route intercept over the runway.
    const justOff = autopilot.update(
      telemetry({
        landed: false,
        altitudeAGL: 120,
        speed: 260,
        headingDeg: 10,
        runwayHeadingDeg: 10,
        bearingDeg: 100
      })
    );
    expect(justOff.phase).toBe("climb");
    expect(Math.abs(justOff.input.roll)).toBeLessThan(0.05);

    // Established in the climb, the same 90° course change is now flown.
    let turning = justOff;
    for (let frame = 0; frame < 30; frame += 1) {
      turning = autopilot.update(
        telemetry({
          landed: false,
          altitudeAGL: 900,
          speed: 200,
          headingDeg: 10,
          runwayHeadingDeg: 10,
          bearingDeg: 100
        })
      );
    }
    expect(turning.input.roll).toBeGreaterThan(0.05);
  });

  it("transitions through climb, approach, landing and parked", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(1_000_000, 51, 0);
    expect(autopilot.update(telemetry({ landed: false, altitudeAGL: 80, speed: 120 })).phase)
      .toBe("flyby");
    completeFlyby(autopilot);
    expect(autopilot.update(telemetry({ landed: false, altitudeAGL: 800, speed: 260 })).phase)
      .toBe("climb");
    expect(autopilot.update(telemetry({ landed: false, altitudeAGL: 3_200, speed: 220, distanceMeters: 50_000 })).phase)
      .toBe("approach");
    const landing = autopilot.update(telemetry({ landed: false, altitudeAGL: 400, speed: 95, distanceMeters: 10_000 }));
    expect(landing.phase).toBe("landing");
    expect(landing.gearDown).toBe(true);
    const parked = autopilot.update(telemetry({ landed: true, altitudeAGL: 0, speed: 0, distanceMeters: 50 }));
    expect(parked.phase).toBe("parked");
    expect(parked.input.brake).toBe(true);
  });

  it("still performs takeoff before approaching a nearby destination", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(20_000, 40.7, -74);
    expect(autopilot.update(telemetry({ distanceMeters: 20_000 })).phase).toBe("takeoff");
    completeFlyby(autopilot, { distanceMeters: 18_000 });
    const initialClimb = autopilot.update(telemetry({
      landed: false,
      altitudeAGL: 800,
      speed: 260,
      distanceMeters: 18_000
    }));
    expect(initialClimb.phase).toBe("climb");
    expect(initialClimb.gearDown).toBe(false);
  });

  it("rate-limits climb commands instead of pulsing the pitch axis once per second", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(1_000_000, 35, -118);
    autopilot.update(telemetry({ landed: false, altitudeAGL: 100, speed: 130 }));
    completeFlyby(autopilot);
    let altitude = 100;
    let verticalSpeed = 8;
    let previousPitch = 0;
    let largestStep = 0;

    for (let frame = 0; frame < 60 * 20; frame += 1) {
      const command = autopilot.update(telemetry({
        landed: false,
        altitudeAGL: altitude,
        verticalSpeed,
        speed: 180,
        throttle: 0.82
      }));
      largestStep = Math.max(largestStep, Math.abs(command.input.pitch - previousPitch));
      previousPitch = command.input.pitch;
      // Stable synthetic climb response; enough lag to expose a controller that
      // alternates between two competing vertical-speed laws.
      verticalSpeed += (command.input.pitch * 82 - verticalSpeed * 0.08) / 60;
      altitude += verticalSpeed / 60;
    }

    expect(largestStep).toBeLessThan(0.012);
    expect(verticalSpeed).toBeGreaterThan(10);
  });

  it("runs bounded airshow maneuvers while cruising with room to spare", () => {
    const autopilot = new ZenAutopilot();
    autopilot.begin(1_000_000, 35, -118);
    // Reach cruise: the opening pass first, then climb above 2,700 m AGL.
    autopilot.update(telemetry({ landed: false, altitudeAGL: 320, speed: 380, mach: 1.15 }));
    completeFlyby(autopilot);
    autopilot.update(telemetry({ landed: false, altitudeAGL: 3_000, speed: 260 }));

    let sawManeuver = false;
    let maxAbs = 0;
    for (let frame = 0; frame < 60 * 40; frame += 1) {
      const command = autopilot.update(telemetry({
        landed: false,
        altitudeAGL: 6_000,
        speed: 300,
        throttle: 0.8,
        distanceMeters: 500_000,
        rollDeg: 0
      }));
      const input = command.input;
      maxAbs = Math.max(maxAbs, Math.abs(input.roll), Math.abs(input.pitch), Math.abs(input.yaw));
      // A maneuver shows up as a deliberate, relaxed-envelope roll.
      if (input.directLaw && Math.abs(input.roll) > 0.5) sawManeuver = true;
    }

    expect(sawManeuver).toBe(true);
    // Every command stays inside the physical stick range — no runaway.
    expect(maxAbs).toBeLessThanOrEqual(1);
  });
});

describe("Zen world selection and map", () => {
  it("accepts any valid latitude/longitude pair", () => {
    expect(parseCoordinateTarget("27.9881, 86.9250")).toMatchObject({
      mode: "overfly",
      latitude: 27.9881,
      longitude: 86.925
    });
    expect(parseCoordinateTarget("100, 200")).toBeNull();
  });

  it("splits a great-circle route at the dateline", () => {
    const segments = greatCircleRoute(
      { latitude: 35, longitude: 170 },
      { latitude: 35, longitude: -170 }
    );
    expect(segments.length).toBe(2);
    expect(segments.flat().length).toBeGreaterThan(20);
  });

  it("resolves the nearest real place and country", () => {
    const airports = [
      { id: "a", municipality: "Delhi", country: "India", latitude: 28.56, longitude: 77.1 },
      { id: "b", municipality: "London", country: "United Kingdom", latitude: 51.47, longitude: -0.45 }
    ] as AirportCatalogEntry[];
    expect(nearestCatalogPlace(airports, 28.6, 77.2).airport?.country).toBe("India");
  });
});
