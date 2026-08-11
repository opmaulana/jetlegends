import { describe, expect, it } from "vitest";
import {
  BuildingGraph,
  BuildingRepresentationResolver,
  approximateBuildingOverlap,
  buildingScale,
  classifyBuilding,
  fitSimpleBuilding,
  generateProceduralBuilding,
  inferBuildingDimensions,
  normalizeBuildingFootprint,
  representationForBuilding,
  resolveRoof,
  type SemanticBuilding
} from "../../src/world/buildings";

const building = (overrides: Partial<SemanticBuilding> = {}): SemanticBuilding => ({
  id: "overture:building:stable",
  footprint: {
    type: "Polygon",
    polygons: [
      {
        outer: [
          { longitude: -74.001, latitude: 40.71 },
          { longitude: -74, latitude: 40.71 },
          { longitude: -74, latitude: 40.711 },
          { longitude: -74.001, latitude: 40.711 },
          { longitude: -74.001, latitude: 40.71 }
        ]
      }
    ]
  },
  sources: [{ dataset: "Microsoft ML Buildings", recordId: "ml-1" }],
  archetype: "residential",
  semanticConfidence: 0.8,
  ...overrides
});

describe("BuildingGraph and procedural geometry", () => {
  it("normalizes rings, holes and multipolygons without reducing them to boxes", () => {
    const normalized = normalizeBuildingFootprint({
      type: "MultiPolygon",
      polygons: [
        {
          outer: [
            { longitude: 0, latitude: 0 },
            { longitude: 0, latitude: 0 },
            { longitude: 1, latitude: 0 },
            { longitude: 1, latitude: 1 },
            { longitude: 0, latitude: 1 }
          ],
          holes: [
            [
              { longitude: 0.2, latitude: 0.2 },
              { longitude: 0.8, latitude: 0.2 },
              { longitude: 0.8, latitude: 0.8 },
              { longitude: 0.2, latitude: 0.8 }
            ]
          ]
        },
        {
          outer: [
            { longitude: 2, latitude: 0 },
            { longitude: 3, latitude: 0 },
            { longitude: 3, latitude: 1 },
            { longitude: 2, latitude: 0 }
          ]
        }
      ]
    });
    expect(normalized?.type).toBe("MultiPolygon");
    expect(normalized?.polygons[0].holes?.[0].length).toBe(5);
  });

  it("uses archetype-specific height/floor inference and roof priors", () => {
    const office = building({ id: "office", archetype: "office", numFloors: 10 });
    expect(inferBuildingDimensions(office).heightMeters).toBeCloseTo(36.5);
    expect(classifyBuilding("university education building")).toBe("education");
    expect(buildingScale(151)).toBe("supertall");
    expect(resolveRoof(building({ heightMeters: 80 })).shape).toBe("flat");
  });

  it("uses provenance for premium/procedural dedup and fails over with the tileset", () => {
    const osm = building({ sources: [{ dataset: "OpenStreetMap", recordId: "w1" }] });
    expect(
      representationForBuilding(osm, {
        osmTilesetHealthy: true,
        proceduralEnabled: true,
        premiumMatched: true
      })
    ).toBe("premium");
    expect(
      representationForBuilding(osm, { osmTilesetHealthy: true, proceduralEnabled: true })
    ).toBe("procedural");
    expect(
      representationForBuilding(osm, { osmTilesetHealthy: false, proceduralEnabled: true })
    ).toBe("procedural");
    expect(
      representationForBuilding(building(), { osmTilesetHealthy: true, proceduralEnabled: true })
    ).toBe("procedural");
    expect(approximateBuildingOverlap(building(), building({ id: "copy" }))).toBeCloseTo(1);
  });

  it("hands representation to premium only after stable coverage and recovers immediately", () => {
    const resolver = new BuildingRepresentationResolver(100, 200);
    expect(resolver.resolve("building", true, 0)).toBe("procedural");
    expect(resolver.stateFor("building")).toBe("premium-pending");
    expect(resolver.resolve("building", true, 99)).toBe("procedural");
    expect(resolver.resolve("building", true, 100)).toBe("premium");

    expect(resolver.resolve("building", false, 110)).toBe("procedural");
    expect(resolver.stateFor("building")).toBe("procedural-recovery");
    expect(resolver.resolve("building", true, 250)).toBe("procedural");
    expect(resolver.resolve("building", true, 310)).toBe("procedural");
    expect(resolver.stateFor("building")).toBe("premium-pending");
    expect(resolver.resolve("building", true, 410)).toBe("premium");
  });

  it("keeps the rectangular instancing fast path and triangulates irregular courtyards", () => {
    expect(fitSimpleBuilding(building()).simple).toBe(true);
    const courtyard = building({
      id: "courtyard",
      footprint: {
        type: "Polygon",
        polygons: [
          {
            outer: [
              { longitude: 0, latitude: 0 },
              { longitude: 0.001, latitude: 0 },
              { longitude: 0.001, latitude: 0.001 },
              { longitude: 0, latitude: 0.001 },
              { longitude: 0, latitude: 0 }
            ],
            holes: [
              [
                { longitude: 0.0003, latitude: 0.0003 },
                { longitude: 0.0007, latitude: 0.0003 },
                { longitude: 0.0007, latitude: 0.0007 },
                { longitude: 0.0003, latitude: 0.0007 },
                { longitude: 0.0003, latitude: 0.0003 }
              ]
            ]
          }
        ]
      },
      heightMeters: 25,
      minHeightMeters: 3
    });
    const geometry = generateProceduralBuilding(courtyard, 17);
    expect(geometry.indices.length).toBeGreaterThan(24);
    expect(geometry.positions.length / 3).toBe(geometry.normals.length / 3);
    expect([...geometry.featureIds].every((value) => value === 17)).toBe(true);
    expect(geometry.minHeightMeters).toBe(3);
    expect(geometry.roofShape).toBe("gabled");
    const roofNormals = [...geometry.normals].filter((_, index) => index % 3 !== 2);
    expect(roofNormals.some((value) => Math.abs(value) > 0.05)).toBe(true);
  });

  it("generates every supported roof family instead of flattening it", () => {
    for (const shape of ["flat", "gabled", "hipped", "pyramidal", "skillion"] as const) {
      const geometry = generateProceduralBuilding(
        building({ id: `roof-${shape}`, heightMeters: 18, roof: { shape, heightMeters: 3 } }),
        4
      );
      expect(geometry.roofShape).toBe(shape);
      expect(geometry.indices.length).toBeGreaterThan(0);
      expect(Math.max(...geometry.positions.filter((_, index) => index % 3 === 2))).toBeCloseTo(18);
      if (shape !== "flat") {
        expect(
          geometry.normals.some((value, index) => index % 3 !== 2 && Math.abs(value) > 0.05)
        ).toBe(true);
      }
    }
  });

  it("attaches building parts to their stable parent GERS identity", () => {
    const graph = new BuildingGraph();
    const parent = building({ id: "parent" });
    graph.activateTile("10/301/385", {
      buildings: [parent],
      parts: [
        {
          id: "part",
          buildingId: "parent",
          footprint: parent.footprint,
          sources: parent.sources,
          minHeightMeters: 12,
          heightMeters: 40
        }
      ]
    });
    expect(graph.buildingCount).toBe(1);
    expect(graph.partCount).toBe(1);
    expect(graph.values()[0].parts?.[0].buildingId).toBe("parent");
  });
});
