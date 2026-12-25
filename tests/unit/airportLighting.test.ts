import { Cartographic, type PointPrimitiveCollection, type Viewer } from "cesium";
import { describe, expect, it } from "vitest";
import {
  CesiumAirportLayer,
  type AirportGround,
  AIRPORT_LIGHT_PROFILES,
  RUNWAY_SURFACE_LIGHT_OFFSET_METERS,
  runwayFixtureAnchor,
  runwayLightFixtureCount
} from "../../src/cesium/CesiumAirportLayer";
import type { AirportCatalogEntry, CatalogRunway } from "../../src/data/AirportCatalog";
import type { DegreesRectangle } from "../../src/world/elevation/ElevationGrid";

const runway: CatalogRunway = {
  id: "04/22",
  lengthM: 3_000,
  widthM: 45,
  surface: "asphalt",
  lighted: true,
  heading: 40,
  leLat: 40.63,
  leLon: -73.79,
  heLat: 40.65,
  heLon: -73.77,
  leElevationM: 4,
  heElevationM: 4
};

describe("airport lighting authority", () => {
  it("creates one deterministic fixture plan only for declared lighted runways", () => {
    const count = runwayLightFixtureCount(runway);
    expect(count).toBeGreaterThan(100);
    expect(runwayLightFixtureCount(runway)).toBe(count);
    expect(runwayLightFixtureCount({ ...runway, lighted: false })).toBe(0);
  });

  it("anchors surface fixtures to the same flat or sloped runway authority", () => {
    const flat = runwayFixtureAnchor(runway, 0.5, { leHeight: -28, heHeight: -28 });
    expect(flat.surfaceHeightMeters).toBe(-28);
    expect(flat.verticalDeltaMeters).toBeCloseTo(RUNWAY_SURFACE_LIGHT_OFFSET_METERS, 8);

    const sloped = runwayFixtureAnchor(runway, 0.25, { leHeight: 100, heHeight: 112 });
    expect(sloped.surfaceHeightMeters).toBe(103);
    expect(sloped.fixtureHeightMeters).toBeCloseTo(103 + RUNWAY_SURFACE_LIGHT_OFFSET_METERS, 8);
  });

  it("keeps white, threshold green, and runway-end red profiles semantically distinct", () => {
    const edge = AIRPORT_LIGHT_PROFILES.edge;
    const threshold = AIRPORT_LIGHT_PROFILES.threshold;
    const end = AIRPORT_LIGHT_PROFILES["runway-end"];
    expect(threshold.color.green).toBeGreaterThan(threshold.color.red);
    expect(end.color.red).toBeGreaterThan(end.color.green);
    expect(edge.pixelSize).toBeLessThan(threshold.pixelSize);
    expect(edge.pixelSize).toBeLessThan(end.pixelSize);
  });
});

describe("airport fixture ground", () => {
  const airport = {
    id: "KJFK",
    icao: "KJFK",
    iata: "JFK",
    name: "John F Kennedy International",
    type: "large_airport",
    municipality: "New York",
    country: "US",
    region: "US-NY",
    continent: "NA",
    latitude: 40.64,
    longitude: -73.78,
    elevationM: 4,
    scheduled: true,
    scenic: false,
    runways: [runway]
  } as unknown as AirportCatalogEntry;

  function fakeViewer() {
    const primitives: unknown[] = [];
    const entities = new Map<string, unknown>();
    const viewer = {
      isDestroyed: () => false,
      entities: {
        add: (entity: { id: string }) => {
          entities.set(entity.id, entity);
          return entity;
        },
        removeById: (id: string) => entities.delete(id)
      },
      scene: {
        primitives: {
          add: (primitive: unknown) => {
            primitives.push(primitive);
            return primitive;
          },
          remove: (primitive: unknown) => {
            primitives.splice(primitives.indexOf(primitive), 1);
            return true;
          }
        },
        globe: {
          getHeight: () => {
            throw new Error("globe.getHeight must not be used to place airport fixtures");
          }
        }
      }
    };
    return { viewer: viewer as unknown as Viewer, primitives, entities };
  }

  function deferredGround(height: number) {
    let settle: () => void = () => undefined;
    let ready = false;
    const ensured: DegreesRectangle[] = [];
    const ground: AirportGround = {
      sample: () => (ready ? height : undefined),
      isReady: () => ready,
      ensure: (rectangle) => {
        ensured.push(rectangle);
        return new Promise<void>((resolve) => {
          settle = () => {
            ready = true;
            resolve();
          };
        });
      }
    };
    return { ground, ensured, settle: () => settle() };
  }

  it("waits for the ground grids, then places every fixture on them", async () => {
    const { viewer, primitives } = fakeViewer();
    const { ground, ensured, settle } = deferredGround(17);
    const layer = new CesiumAirportLayer(viewer, ground);
    layer.setCatalog([airport]);
    layer.updateNearby(airport.latitude, airport.longitude, true);
    expect(layer.lightCount).toBe(0);
    expect(ensured).toHaveLength(1);
    const rectangle = ensured[0];
    for (const [latitude, longitude] of [
      [runway.leLat, runway.leLon],
      [runway.heLat, runway.heLon]
    ]) {
      expect(latitude).toBeGreaterThan(rectangle.south);
      expect(latitude).toBeLessThan(rectangle.north);
      expect(longitude).toBeGreaterThan(rectangle.west);
      expect(longitude).toBeLessThan(rectangle.east);
    }
    settle();
    await Promise.resolve();
    await Promise.resolve();
    expect(primitives).toHaveLength(1);
    expect(layer.lightCount).toBe(runwayLightFixtureCount(runway) + 1);
    const lights = primitives[0] as PointPrimitiveCollection;
    let onGround = 0;
    for (let index = 0; index < lights.length; index += 1) {
      const point = lights.get(index);
      const height = Cartographic.fromCartesian(point.position).height;
      if (point.id === "edge" || point.id === "centerline") {
        expect(height).toBeCloseTo(17 + RUNWAY_SURFACE_LIGHT_OFFSET_METERS, 3);
        onGround += 1;
      }
    }
    expect(onGround).toBeGreaterThan(50);
  });

  it("drops a build that was superseded while its ground was loading", async () => {
    const { viewer, primitives } = fakeViewer();
    const { ground, settle } = deferredGround(17);
    const layer = new CesiumAirportLayer(viewer, ground);
    layer.setCatalog([airport]);
    layer.updateNearby(airport.latitude, airport.longitude, true);
    layer.clear();
    settle();
    await Promise.resolve();
    await Promise.resolve();
    expect(primitives).toHaveLength(0);
    expect(layer.lightCount).toBe(0);
  });

  it("falls back to catalogue heights without a ground service, never to Cesium picks", () => {
    const { viewer } = fakeViewer();
    const layer = new CesiumAirportLayer(viewer);
    layer.setCatalog([airport]);
    layer.updateNearby(airport.latitude, airport.longitude, true);
    expect(layer.lightCount).toBe(runwayLightFixtureCount(runway) + 1);
  });
});
