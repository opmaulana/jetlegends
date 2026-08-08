import { describe, expect, it } from "vitest";
import {
  WGS84_A,
  WGS84_B,
  ecefToGeodetic,
  ecefToENU,
  enuToECEF,
  geodeticToECEF,
  haversineDistance,
  initialBearing,
  wrapLongitudeDeg,
  clampLatitudeDeg,
  type GeodeticCoord
} from "../../src/world/GeoCoordinates";

describe("GeoCoordinates Math & Conversions", () => {
  it("converts Equator at sea level accurately", () => {
    const geo: GeodeticCoord = { latitude: 0, longitude: 0, altitude: 0 };
    const ecef = geodeticToECEF(geo);
    expect(ecef.x).toBeCloseTo(WGS84_A, 1);
    expect(ecef.y).toBeCloseTo(0, 1);
    expect(ecef.z).toBeCloseTo(0, 1);

    const roundTrip = ecefToGeodetic(ecef);
    expect(roundTrip.latitude).toBeCloseTo(geo.latitude, 6);
    expect(roundTrip.longitude).toBeCloseTo(geo.longitude, 6);
    expect(roundTrip.altitude).toBeCloseTo(geo.altitude, 3);
  });

  it("converts North Pole at sea level accurately", () => {
    const geo: GeodeticCoord = { latitude: 90, longitude: 0, altitude: 0 };
    const ecef = geodeticToECEF(geo);
    expect(ecef.x).toBeCloseTo(0, 1);
    expect(ecef.y).toBeCloseTo(0, 1);
    expect(ecef.z).toBeCloseTo(WGS84_B, 1);

    const roundTrip = ecefToGeodetic(ecef);
    expect(roundTrip.latitude).toBeCloseTo(90, 5);
    expect(roundTrip.altitude).toBeCloseTo(0, 3);
  });

  it("converts South Pole accurately", () => {
    const geo: GeodeticCoord = { latitude: -90, longitude: 0, altitude: 500 };
    const ecef = geodeticToECEF(geo);
    expect(ecef.z).toBeCloseTo(-WGS84_B - 500, 1);

    const roundTrip = ecefToGeodetic(ecef);
    expect(roundTrip.latitude).toBeCloseTo(-90, 5);
    expect(roundTrip.altitude).toBeCloseTo(500, 3);
  });

  it("handles high orbital altitude (400 km) round-trip", () => {
    const geo: GeodeticCoord = { latitude: 37.7749, longitude: -122.4194, altitude: 400000 };
    const ecef = geodeticToECEF(geo);
    const roundTrip = ecefToGeodetic(ecef);

    expect(roundTrip.latitude).toBeCloseTo(geo.latitude, 5);
    expect(roundTrip.longitude).toBeCloseTo(geo.longitude, 5);
    expect(roundTrip.altitude).toBeCloseTo(geo.altitude, 2);
  });

  it("converts between ECEF and local ENU coordinates round-trip", () => {
    const refGeo: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 4 }; // KJFK
    const targetGeo: GeodeticCoord = { latitude: 40.6513, longitude: -73.7681, altitude: 500 };

    const targetECEF = geodeticToECEF(targetGeo);
    const enu = ecefToENU(targetECEF, refGeo);

    // Should have positive East, North, and Up values
    expect(enu.east).toBeGreaterThan(0);
    expect(enu.north).toBeGreaterThan(0);
    expect(enu.up).toBeGreaterThan(0);

    const reconstructedECEF = enuToECEF(enu, refGeo);
    expect(reconstructedECEF.x).toBeCloseTo(targetECEF.x, 3);
    expect(reconstructedECEF.y).toBeCloseTo(targetECEF.y, 3);
    expect(reconstructedECEF.z).toBeCloseTo(targetECEF.z, 3);
  });

  it("wraps longitudes and clamps latitudes correctly", () => {
    expect(wrapLongitudeDeg(190)).toBe(-170);
    expect(wrapLongitudeDeg(-200)).toBe(160);
    expect(wrapLongitudeDeg(180)).toBe(180);
    expect(clampLatitudeDeg(95)).toBe(90);
    expect(clampLatitudeDeg(-100)).toBe(-90);
  });

  it("calculates haversine distance and initial bearing", () => {
    const kjfk: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 0 };
    const egll: GeodeticCoord = { latitude: 51.47, longitude: -0.4543, altitude: 0 };

    const distance = haversineDistance(kjfk, egll);
    // Transatlantic distance ~5,500 km
    expect(distance / 1000).toBeGreaterThan(5400);
    expect(distance / 1000).toBeLessThan(5700);

    const bearing = initialBearing(kjfk, egll);
    // Heading from NY to London initially points North-East (~50 degrees)
    expect(bearing).toBeGreaterThan(40);
    expect(bearing).toBeLessThan(65);
  });
});
