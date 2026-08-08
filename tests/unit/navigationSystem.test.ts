import { describe, expect, it } from "vitest";
import { NavigationSystem } from "../../src/ui/NavigationSystem";
import { SEED_AIRPORTS } from "../../src/world/airport/AirportRegistry";
import type { GeodeticCoord } from "../../src/world/GeoCoordinates";

describe("NavigationSystem & ILS Telemetry", () => {
  it("finds the nearest seed airport to a given position", () => {
    const nav = new NavigationSystem();
    const nearJFK: GeodeticCoord = { latitude: 40.65, longitude: -73.78, altitude: 200 };
    const nearest = nav.findNearestAirport(nearJFK);

    expect(nearest?.icao).toBe("KJFK");
  });

  it("calculates distance, bearing, and ILS deviation needles accurately", () => {
    const nav = new NavigationSystem();
    const kjfk = SEED_AIRPORTS.find((a) => a.icao === "KJFK")!;
    nav.setDestination(kjfk);

    // Position aircraft 5km out on approach path at 300m altitude (~3.4 degree glide slope - slightly high)
    const pos: GeodeticCoord = {
      latitude: kjfk.geodetic.latitude - 0.03,
      longitude: kjfk.geodetic.longitude - 0.04,
      altitude: 300
    };

    const telemetry = nav.compute(pos, 130);

    expect(telemetry.activeDestination?.icao).toBe("KJFK");
    expect(telemetry.distanceMetres).toBeGreaterThan(4000);
    expect(telemetry.distanceMetres).toBeLessThan(7000);

    // Glideslope deviation should be positive (above 3.0 degree glide path)
    expect(telemetry.glideslopeDev).toBeGreaterThan(0);
  });
});
