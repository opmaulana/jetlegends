import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { clearAirports, findRunway, registerAirport } from "../../src/world/airport/AirportRegistry";
import { getAircraftById } from "../../src/data/aircraft";
import {
  DT,
  FlightDynamics,
  NO_WIND,
  assisted,
  createFlightState,
  neutral,
  type FlightConfig,
  type FlightState
} from "./helpers/flight";

/**
 * The runway-end takeoff assist must only ever rescue a *takeoff*: it arms at
 * high power on the roll, never during a low-power landing rollout past the same
 * stretch of pavement. This pins down the throttle gate that separates the two.
 */

const raptor = getAircraftById("f-22-raptor");
const RUNWAY_LENGTH = 3_460;
const cfg: FlightConfig = { ...assisted, crashesEnabled: false };

function installRunway(): void {
  clearAirports();
  registerAirport({
    id: "test",
    x: 0,
    z: 0,
    elevation: 0,
    heading: 0,
    runwayLength: RUNWAY_LENGTH,
    runwayWidth: 60,
    flatRadius: 4_000,
    blendRadius: 6_000
  });
}

/** Near the far end of the runway, rolling fast but at idle. */
function rollingOutIdle(): FlightState {
  const state = createFlightState(
    raptor,
    new THREE.Vector3(0, 3.2, RUNWAY_LENGTH / 2 - 300),
    0
  );
  state.landed = true;
  state.gearDown = true;
  state.throttle = 0.1;
  state.velocity.set(0, 0, 80); // ~155 kt, well above rotation speed
  return state;
}

describe("runway fix", () => {
  it("reports the runway heading so travel direction can be resolved", () => {
    installRunway();
    const fix = findRunway(0, 0);
    expect(fix?.onRunway).toBe(true);
    expect(fix?.heading).toBe(0);
  });
});

describe("runway-end assist", () => {
  it("does not fly an idle, fast rollout off the end", () => {
    installRunway();
    const state = rollingOutIdle();
    const dynamics = new FlightDynamics();
    // Idle, brakes on, stick centred: this is a landing rollout, not a takeoff.
    const input = { ...neutral, throttle: -1, brake: true };
    for (let step = 0; step < Math.round(8 / DT); step += 1) {
      dynamics.update(state, raptor, input, cfg, NO_WIND, 0, DT);
    }
    // The assist stayed out of it — the aircraft never rotated itself airborne.
    expect(state.landed).toBe(true);
    expect(Math.abs(dynamics.telemetry.elevator)).toBeLessThan(0.2);
  });
});
