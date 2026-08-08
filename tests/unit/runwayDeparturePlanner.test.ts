import { describe, expect, it } from "vitest";
import type { AirportRunwaySite } from "../../src/world/airport/AirportRegistry";
import { planRunwayDeparture } from "../../src/world/airport/RunwayDeparturePlanner";

function runway(overrides: Partial<AirportRunwaySite> = {}): AirportRunwaySite {
  return {
    id: "06/24",
    x: 0,
    z: 0,
    heading: Math.PI / 3,
    length: 527,
    width: 30,
    surface: "ASP",
    lighted: false,
    leElevation: -75,
    heElevation: -14,
    ...overrides
  };
}

describe("planRunwayDeparture", () => {
  it("launches Lukla downhill on reciprocal runway 24", () => {
    const lukla = runway();
    const along06 = (x: number, z: number) =>
      x * Math.sin(lukla.heading) + z * Math.cos(lukla.heading);
    // Terrain climbs steeply toward runway 06's departure and falls into the
    // Dudh Kosi valley beyond reciprocal 24.
    const plan = planRunwayDeparture([lukla], (x, z) => along06(x, z) * 0.116);

    expect(plan.reversed).toBe(true);
    expect(plan.heading * 180 / Math.PI).toBeCloseTo(240, 5);
    expect(plan.minimumClearance).toBeGreaterThan(0);
  });

  it("chooses the direction with better terrain clearance on a level runway", () => {
    const level = runway({ heading: 0, length: 1_200, leElevation: 0, heElevation: 0 });
    const plan = planRunwayDeparture([level], (_x, z) => z > 600 ? 500 : 0);
    expect(plan.reversed).toBe(true);
    expect(plan.heading).toBeCloseTo(Math.PI);
  });

  it("prefers runway length when obstacle clearance is equivalent", () => {
    const short = runway({ id: "09/27", heading: Math.PI / 2, length: 900 });
    const long = runway({ id: "18/36", heading: 0, length: 2_400 });
    const plan = planRunwayDeparture([short, long], () => 0);
    expect(plan.runway.id).toBe("18/36");
  });
});
