import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runwayGeometryFromThresholds } from "../../src/world/airport/AirportRegistry";
import { planRunwayDeparture } from "../../src/world/airport/RunwayDeparturePlanner";
import {
  ecefToENU,
  geodeticToECEF,
  headingToRenderYaw,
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
  // Render-local +X is west; see `enuToRenderLocal`.
  return { x: -enu.east, z: enu.north };
}

/**
 * Rebuild the two ends of the slab exactly as AirportBuilder draws it: a plane
 * of `length` along local +Z, centred at (x, z), yawed about +Y. Three's
 * Y-rotation sends +Z to (sin a, 0, cos a), and `heading` is a compass bearing,
 * so it becomes a render yaw first.
 */
function slabEndpoints(geometry: {
  x: number;
  z: number;
  length: number;
  heading: number;
}) {
  const half = geometry.length / 2;
  const yaw = headingToRenderYaw(geometry.heading);
  const alongX = Math.sin(yaw);
  const alongZ = Math.cos(yaw);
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

/**
 * The departure point has to be *on the runway*, pointing down it.
 *
 * This regressed twice during the render-frame migration, in two different
 * places, and both times the symptom was the same: the aircraft spawned
 * somewhere across the airfield facing an arbitrary direction. Runway headings
 * are compass bearings and the geometry they lay out is in render space — and
 * every place that forgets the conversion between the two produces exactly this.
 */
describe("the runway departure point", () => {
  const along = (headingRadians: number) => {
    const yaw = headingToRenderYaw(headingRadians);
    return { x: Math.sin(yaw), z: Math.cos(yaw) };
  };

  it("puts the aircraft on the centreline, at a threshold, facing down the strip", () => {
    // A runway laid out from its own geometry, exactly as the registry builds it.
    for (const headingDegrees of [0, 45, 90, 130, 180, 250, 310]) {
      const heading = (headingDegrees * Math.PI) / 180;
      const length = 3_000;
      const axis = along(heading);
      const site = {
        id: "TEST",
        x: 0,
        z: 0,
        length,
        width: 45,
        heading,
        elevation: 0,
        surface: "asphalt",
        lighted: true
      } as unknown as Parameters<typeof planRunwayDeparture>[0][number];

      const plan = planRunwayDeparture([site], () => 0);

      // Distance from the runway centre, along its own axis and across it.
      const alongDistance = plan.startX * axis.x + plan.startZ * axis.z;
      const crossDistance = plan.startX * axis.z - plan.startZ * axis.x;

      // On the centreline …
      expect(Math.abs(crossDistance)).toBeLessThan(1);
      // … at one end, not in the middle and not off the end …
      expect(Math.abs(alongDistance)).toBeGreaterThan(length * 0.3);
      expect(Math.abs(alongDistance)).toBeLessThan(length * 0.55);

      // … and pointing along the strip, toward the far end rather than off it.
      const departure = along(plan.heading);
      const alignment = departure.x * axis.x + departure.z * axis.z;
      expect(Math.abs(alignment)).toBeCloseTo(1, 6);
      // Facing away from the threshold it starts at: the whole runway ahead.
      expect(Math.sign(alignment)).toBe(-Math.sign(alongDistance));
    }
  });
});
