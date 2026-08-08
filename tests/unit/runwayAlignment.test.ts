import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runwayGeometryFromThresholds } from "../../src/world/airport/AirportRegistry";
import {
  ecefToENU,
  geodeticToECEF,
  type GeodeticCoord
} from "../../src/world/GeoCoordinates";

interface CatalogRunway {
  id: string;
  lengthM: number;
  heading: number;
  leLat: number;
  leLon: number;
  heLat: number;
  heLon: number;
}

interface CatalogAirport {
  icao?: string;
  latitude: number;
  longitude: number;
  elevationM: number;
  runways?: CatalogRunway[];
}

function loadCatalog(): CatalogAirport[] {
  const raw = JSON.parse(readFileSync("public/data/airports.json", "utf8")) as unknown;
  if (Array.isArray(raw)) return raw as CatalogAirport[];
  const record = raw as Record<string, unknown>;
  return (record.airports ?? Object.values(record)[0]) as CatalogAirport[];
}

/** Render-local ENU (X east, Y up, Z north), matching FloatingOrigin. */
function toRenderLocal(geo: GeodeticCoord, origin: GeodeticCoord) {
  const enu = ecefToENU(geodeticToECEF(geo), origin);
  return { x: enu.east, z: enu.north };
}

/**
 * Rebuild the two ends of the slab exactly as AirportBuilder draws it: a plane
 * of `length` along local +Z, centred at (x, z), yawed by `heading` about +Y.
 * Three's Y-rotation sends +Z to (sin a, 0, cos a).
 */
function slabEndpoints(geometry: {
  x: number;
  z: number;
  length: number;
  heading: number;
}) {
  const half = geometry.length / 2;
  const alongX = Math.sin(geometry.heading);
  const alongZ = Math.cos(geometry.heading);
  return {
    le: { x: geometry.x - alongX * half, z: geometry.z - alongZ * half },
    he: { x: geometry.x + alongX * half, z: geometry.z + alongZ * half }
  };
}

const distance = (a: { x: number; z: number }, b: { x: number; z: number }) =>
  Math.hypot(a.x - b.x, a.z - b.z);

describe("runwayGeometryFromThresholds", () => {
  const catalog = loadCatalog();

  /**
   * The strong claim: the drawn slab's ends land on the published thresholds.
   * This is what makes painted markings sit on the real ones in imagery, and it
   * pins the yaw convention — a sign flip on the bearing, or swapping the ENU
   * axis order, would move a threshold by a full runway length.
   */
  it("reproduces published thresholds across the whole catalog", () => {
    let checked = 0;
    let worst = { icao: "", id: "", error: 0 };

    for (const airport of catalog) {
      if (!airport.runways?.length) continue;
      const origin: GeodeticCoord = {
        latitude: airport.latitude,
        longitude: airport.longitude,
        altitude: airport.elevationM
      };

      for (const runway of airport.runways) {
        const le = toRenderLocal(
          { latitude: runway.leLat, longitude: runway.leLon, altitude: airport.elevationM },
          origin
        );
        const he = toRenderLocal(
          { latitude: runway.heLat, longitude: runway.heLon, altitude: airport.elevationM },
          origin
        );
        const geometry = runwayGeometryFromThresholds(
          le,
          he,
          runway.lengthM,
          (runway.heading * Math.PI) / 180
        );
        // Records with placeholder thresholds fall back to declared length and
        // cannot be expected to reproduce anything.
        if (distance(le, he) < 100) continue;

        const slab = slabEndpoints(geometry);
        const error = Math.max(distance(slab.le, le), distance(slab.he, he));
        if (error > worst.error) {
          worst = { icao: airport.icao ?? "?", id: runway.id, error };
        }
        checked += 1;
      }
    }

    expect(checked).toBeGreaterThan(5000);
    expect(worst.error, `worst: ${worst.icao} ${worst.id} = ${worst.error.toFixed(3)} m`)
      .toBeLessThan(0.001);
  });

  /**
   * Regression guard. `lengthM` is pavement length including displaced
   * thresholds; the threshold coordinates are where the markings are. Anyone
   * reintroducing `lengthM` as the slab length puts Dubai's runway ends 424 m
   * past the real ones, so this documents that the two genuinely differ.
   */
  it("does not use declared pavement length when thresholds disagree with it", () => {
    const dubai = catalog.find((entry) => entry.icao === "OMDB");
    const runway = dubai?.runways?.find((entry) => entry.id === "12R/30L");
    expect(runway).toBeDefined();
    if (!runway || !dubai) return;

    const origin: GeodeticCoord = {
      latitude: dubai.latitude,
      longitude: dubai.longitude,
      altitude: dubai.elevationM
    };
    const le = toRenderLocal(
      { latitude: runway.leLat, longitude: runway.leLon, altitude: dubai.elevationM },
      origin
    );
    const he = toRenderLocal(
      { latitude: runway.heLat, longitude: runway.heLon, altitude: dubai.elevationM },
      origin
    );
    const geometry = runwayGeometryFromThresholds(le, he, runway.lengthM, 0);

    expect(runway.lengthM).toBeGreaterThan(4400);
    expect(geometry.length).toBeCloseTo(3600, -2);
    expect(runway.lengthM - geometry.length).toBeGreaterThan(800);
  });

  it("falls back to declared length and heading when thresholds are unusable", () => {
    const heading = (135 * Math.PI) / 180;
    const geometry = runwayGeometryFromThresholds(
      { x: 10, z: 10 },
      { x: 10, z: 10 },
      2500,
      heading
    );
    expect(geometry.length).toBe(2500);
    expect(geometry.heading).toBe(heading);
    expect(geometry.x).toBe(10);
    expect(geometry.z).toBe(10);
  });
});
