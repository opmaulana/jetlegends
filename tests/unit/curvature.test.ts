import { describe, it, expect } from "vitest";
import * as THREE from "three";
import {
  geodeticToECEF,
  ecefToENU,
  ecefToGeodetic,
  WGS84_A,
  type GeodeticCoord
} from "../../src/world/GeoCoordinates";
import { farPlaneForAltitude } from "../../src/game/SceneManager";

describe("WGS84 Planetary Curvature Verification", () => {
  const JFK: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 0 };
  it("keeps the geometric horizon inside the camera view while climbing", () => {
    expect(farPlaneForAltitude(0)).toBe(30_000);
    expect(farPlaneForAltitude(40_000)).toBeGreaterThan(800_000);
    expect(farPlaneForAltitude(400_000)).toBeGreaterThan(2_000_000);
    expect(farPlaneForAltitude(1_000_000)).toBeGreaterThan(3_000_000);
  });
  it("proves divergence of local Up vectors with increasing distance", () => {
    // Normal to ellipsoid at JFK
    const latRadJFK = (JFK.latitude * Math.PI) / 180;
    const lonRadJFK = (JFK.longitude * Math.PI) / 180;
    const upJFK = new THREE.Vector3(
      Math.cos(latRadJFK) * Math.cos(lonRadJFK),
      Math.cos(latRadJFK) * Math.sin(lonRadJFK),
      Math.sin(latRadJFK)
    ).normalize();

    const distancesKm = [10, 100, 500, 1000];
    let prevAngle = 0;

    for (const distKm of distancesKm) {
      // Shift latitude northwards by equivalent distance: 1 deg lat ≈ 111 km
      const deltaLat = distKm / 111.0;
      const targetGeo: GeodeticCoord = {
        latitude: JFK.latitude + deltaLat,
        longitude: JFK.longitude,
        altitude: 0
      };

      const targetLatRad = (targetGeo.latitude * Math.PI) / 180;
      const targetLonRad = (targetGeo.longitude * Math.PI) / 180;
      const upTarget = new THREE.Vector3(
        Math.cos(targetLatRad) * Math.cos(targetLonRad),
        Math.cos(targetLatRad) * Math.sin(targetLonRad),
        Math.sin(targetLatRad)
      ).normalize();

      const angleRad = upJFK.angleTo(upTarget);

      // Divergence must strictly increase with distance
      expect(angleRad).toBeGreaterThan(prevAngle);
      prevAngle = angleRad;

      // Check expected angular divergence: ~distKm / EarthRadius
      const expectedAngleRad = (distKm * 1000) / WGS84_A;
      expect(Math.abs(angleRad - expectedAngleRad)).toBeLessThan(0.01);
    }
  });

  it("proves geometric terrain drop follows d² / (2R) curvature formula", () => {
    // Tangent plane at JFK: ENU frame centered at JFK
    const distancesKm = [1, 5, 10, 50];

    for (const distKm of distancesKm) {
      // Point distKm north of JFK along ellipsoid
      const deltaLat = distKm / 111.0;
      const targetGeo: GeodeticCoord = {
        latitude: JFK.latitude + deltaLat,
        longitude: JFK.longitude,
        altitude: 0
      };

      const ecefTarget = geodeticToECEF(targetGeo);
      const enuTarget = ecefToENU(ecefTarget, JFK);

      // In tangent ENU plane, Up (Y) is perpendicular to the tangent plane at JFK.
      // As you move away along the curved surface, the local terrain drops below Y=0.
      const actualDrop = -enuTarget.up; // drop is positive downward

      const distanceMetres = distKm * 1000;
      const theoreticalDrop = (distanceMetres * distanceMetres) / (2 * WGS84_A);

      // Actual drop on WGS84 ellipsoid should closely match d²/(2R) for moderate distances
      expect(actualDrop).toBeGreaterThan(0);
      expect(Math.abs(actualDrop - theoreticalDrop) / theoreticalDrop).toBeLessThan(0.05);
    }
  });

  it("verifies round-trip Geodetic <-> ECEF precision across polar and equatorial positions", () => {
    const testPoints: GeodeticCoord[] = [
      { latitude: 0, longitude: 0, altitude: 0 },
      { latitude: 89.9, longitude: 0, altitude: 100 },
      { latitude: -85, longitude: 179.9, altitude: 500 },
      { latitude: 45, longitude: -120, altitude: 10000 },
      { latitude: -33.8688, longitude: 151.2093, altitude: 50 } // Sydney
    ];

    for (const geo of testPoints) {
      const ecef = geodeticToECEF(geo);
      const backGeo = ecefToGeodetic(ecef);

      expect(backGeo.latitude).toBeCloseTo(geo.latitude, 5);
      expect(backGeo.longitude).toBeCloseTo(geo.longitude, 5);
      expect(backGeo.altitude).toBeCloseTo(geo.altitude, 2);
    }
  });
});
