import { describe, expect, it } from "vitest";

import type { SemanticBuilding } from "../../src/world/buildings";
import {
  LandmarkRegistry,
  capUrbanArchetypeBuckets,
  classifyUrbanMorphology,
  defaultLandmarkRegistry,
  describeUrbanBuilding,
  matchLandmark,
  measureUrbanFootprint,
  readUrbanConfig,
  stableUrbanSeed,
  URBAN_DESCRIPTOR_FLAGS,
  urbanDistrictSeed,
  type UrbanBuildingDescriptor
} from "../../src/world/urban";

function rectangle(
  id: string,
  longitude: number,
  latitude: number,
  widthMeters: number,
  depthMeters: number,
  overrides: Partial<SemanticBuilding> = {}
): SemanticBuilding {
  const dx = widthMeters / (111_320 * Math.cos((latitude * Math.PI) / 180) * 2);
  const dy = depthMeters / (110_540 * 2);
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: longitude - dx, latitude: latitude - dy },
            { longitude: longitude + dx, latitude: latitude - dy },
            { longitude: longitude + dx, latitude: latitude + dy },
            { longitude: longitude - dx, latitude: latitude + dy },
            { longitude: longitude - dx, latitude: latitude - dy }
          ]
        }
      ]
    },
    sources: [{ dataset: "OpenStreetMap", recordId: `w-${id}` }],
    archetype: "residential",
    semanticConfidence: 0.9,
    ...overrides
  };
}

describe("urban morphology and descriptors", () => {
  it("measures real footprint orientation and separates shape from building use", () => {
    const row = rectangle("row", -0.12, 51.5, 80, 12, { heightMeters: 14 });
    const metrics = measureUrbanFootprint(row);
    expect(metrics.areaSquareMeters).toBeCloseTo(960, -1);
    expect(metrics.aspectRatio).toBeGreaterThan(6);
    expect(metrics.envelopeFill).toBeGreaterThan(0.99);
    expect(classifyUrbanMorphology(row, metrics)).toBe("row-building");

    const warehouse = rectangle("warehouse", -0.13, 51.5, 100, 35, {
      archetype: "warehouse",
      heightMeters: 12
    });
    expect(classifyUrbanMorphology(warehouse)).toBe("warehouse");
  });

  it("uses an area-weighted centroid for multipart footprints", () => {
    const large = rectangle("large", 10, 20, 100, 100).footprint.polygons[0];
    const small = rectangle("small", 10.01, 20, 10, 10).footprint.polygons[0];
    const metrics = measureUrbanFootprint({
      type: "MultiPolygon",
      polygons: [large, small]
    });
    expect(metrics.longitude).toBeLessThan(10.001);
    expect(metrics.polygonCount).toBe(2);
  });

  it("uses source parts to distinguish podium and setback towers", () => {
    const tower = rectangle("parts", 4.9, 52.37, 45, 40, {
      archetype: "office",
      heightMeters: 150
    });
    tower.parts = [
      {
        id: "podium",
        buildingId: tower.id,
        footprint: tower.footprint,
        sources: tower.sources,
        heightMeters: 24
      },
      {
        id: "shaft",
        buildingId: tower.id,
        footprint: tower.footprint,
        sources: tower.sources,
        heightMeters: 150
      }
    ];
    expect(classifyUrbanMorphology(tower)).toBe("podium-tower");
  });

  it("is deterministic across reloads while correlating nearby district style", () => {
    const source = rectangle("stable", 72.8777, 19.076, 28, 22, {
      archetype: "mixed-use",
      heightMeters: 52
    });
    const first = describeUrbanBuilding(source);
    const second = describeUrbanBuilding(structuredClone(source));
    expect(second).toEqual(first);
    expect(first.facadeSeed).toBe(
      stableUrbanSeed("stable:facade:" + urbanDistrictSeed(72.8777, 19.076))
    );
    expect(urbanDistrictSeed(72.8777, 19.076)).toBe(urbanDistrictSeed(72.879, 19.078));
    expect(urbanDistrictSeed(72.8777, 19.076)).not.toBe(urbanDistrictSeed(72.95, 19.15));
  });

  it("does not label generated fallback geometry or height as source-authoritative", () => {
    const generated = rectangle("generated", 13, -6, 20, 16, {
      heightMeters: 18,
      sources: [{ dataset: "synthetic fallback" }]
    });
    const descriptor = describeUrbanBuilding(generated);
    expect(descriptor.flags & URBAN_DESCRIPTOR_FLAGS.GENERATED_FALLBACK).not.toBe(0);
    expect(descriptor.flags & URBAN_DESCRIPTOR_FLAGS.AUTHORITATIVE_FOOTPRINT).toBe(0);
    expect(descriptor.flags & URBAN_DESCRIPTOR_FLAGS.AUTHORITATIVE_HEIGHT).toBe(0);
  });

  it("caps geometry buckets deterministically instead of growing with buildings", () => {
    const archetypes: UrbanBuildingDescriptor["archetype"][] = [
      "slab",
      "slab",
      "warehouse",
      "perimeter",
      "crowned-tower",
      "cylindrical-tower"
    ];
    const descriptors = archetypes.map((archetype, index) => ({
      ...describeUrbanBuilding(rectangle(`cap-${index}`, index, 0, 20, 20)),
      archetype
    }));
    const capped = capUrbanArchetypeBuckets(descriptors, 3);
    expect(new Set(capped.map((entry) => entry.archetype)).size).toBeLessThanOrEqual(3);
    expect(capUrbanArchetypeBuckets(descriptors, 3)).toEqual(capped);

    const protectedDescriptor = {
      ...descriptors[0],
      archetype: "source-exact" as const,
      geometryPath: "landmark" as const
    };
    const withProtected = capUrbanArchetypeBuckets([...descriptors, protectedDescriptor], 2);
    expect(withProtected.at(-1)).toBe(protectedDescriptor);
    expect(
      new Set(
        withProtected
          .filter((entry) => entry.geometryPath === "instanced")
          .map((entry) => entry.archetype)
      ).size
    ).toBeLessThanOrEqual(2);
  });
});

describe("landmark protection", () => {
  it("prefers a stable source id over fuzzy matching", () => {
    const source = rectangle("source-landmark", 0, 0, 40, 40);
    const definition = {
      ...defaultLandmarkRegistry.definitions[0],
      canonicalId: "source-id-test",
      sourceIds: ["w-source-landmark"],
      longitude: 120,
      latitude: -30
    };
    expect(matchLandmark(source, [definition])).toMatchObject({
      matchMethod: "source-id",
      confidence: 1,
      definition: { canonicalId: "source-id-test" }
    });
  });

  it("ships only locally verified Overture hero ids", () => {
    const verified = new Map([
      ["london-eye", "81f82996-243f-4ab3-85c2-d2c72d863dd6"],
      ["empire-state-building", "0e8abfe5-a7f3-4e8e-b6f0-db1fb0bb5b0c"],
      ["one-world-trade-center", "619188bb-d1a3-4dae-9399-b971a791a5d4"]
    ]);
    for (const [canonicalId, sourceId] of verified) {
      const definition = defaultLandmarkRegistry.definition(canonicalId)!;
      expect(definition.sourceIds).toContain(sourceId);
      expect(
        matchLandmark({ id: sourceId, sources: [], footprint: { type: "Polygon", polygons: [] } })
      ).toMatchObject({ matchMethod: "source-id", definition: { canonicalId } });
    }
  });

  it("matches by canonical name and coordinate", () => {
    const burj = rectangle("candidate", 55.274376, 25.197197, 55, 55, {
      name: "Burj Khalifa",
      archetype: "office",
      heightMeters: 828
    });
    expect(matchLandmark(burj)?.definition.canonicalId).toBe("burj-khalifa");
    const descriptor = describeUrbanBuilding(burj);
    expect(descriptor.morphology).toBe("landmark");
    expect(descriptor.geometryPath).toBe("landmark");
    expect(descriptor.archetype).toBe("source-exact");
  });

  it("uses a tight geometry fallback for legacy nameless tiles without matching nearby towers", () => {
    const burj = rectangle("legacy-burj", 55.274376, 25.197197, 55, 55, {
      archetype: "office",
      heightMeters: 828
    });
    expect(matchLandmark(burj)?.matchMethod).toBe("geometry-coordinate");
    expect(matchLandmark({ ...burj, id: "ordinary", heightMeters: 160 })).toBeUndefined();
    expect(matchLandmark({ ...burj, name: "Nearby Office" })).toBeUndefined();
  });

  it("only excludes generic geometry when the hero owner is active", () => {
    const registry = new LandmarkRegistry(defaultLandmarkRegistry.definitions);
    expect(registry.excludesGenericAt(55.2744, 25.1972, [])).toBe(false);
    expect(registry.excludesGenericAt(55.2744, 25.1972, ["burj-khalifa"])).toBe(true);
    expect(registry.excludesGenericAt(55.2744, 25.1972, ["burj-khalifa"], "burj-khalifa")).toBe(
      false
    );
  });
});

describe("urban feature gates", () => {
  it("keeps shipping behavior legacy by default", () => {
    expect(readUrbanConfig({})).toEqual({
      mode: "legacy",
      enabled: false,
      useCompiledTiles: false,
      useArchetypes: false,
      useExactFootprints: false,
      useRooftopDetails: false,
      useNightFacades: false,
      useSigns: false,
      useLandmarks: false,
      useRegionalProfiles: false
    });
  });

  it("does not let individual switches promote authoritative legacy mode", () => {
    expect(
      readUrbanConfig({
        VITE_URBAN_MODE: "legacy",
        VITE_URBAN_ENABLED: "true",
        VITE_URBAN_USE_COMPILED_TILES: "true",
        VITE_URBAN_USE_ARCHETYPES: "true",
        VITE_URBAN_USE_LANDMARKS: "true"
      })
    ).toEqual(readUrbanConfig({ VITE_URBAN_MODE: "legacy" }));
  });

  it("makes compiled-basic data-only and refuses unprotected archetypes", () => {
    const basic = readUrbanConfig({ VITE_URBAN_MODE: "compiled-basic" });
    expect(basic.useCompiledTiles).toBe(true);
    expect(basic.useArchetypes).toBe(false);
    expect(basic.useLandmarks).toBe(true);

    const protectedArchetypes = readUrbanConfig({
      VITE_URBAN_MODE: "archetypes",
      VITE_URBAN_USE_LANDMARKS: "false"
    });
    expect(protectedArchetypes.useArchetypes).toBe(true);
    expect(protectedArchetypes.useLandmarks).toBe(true);

    expect(
      readUrbanConfig({
        VITE_URBAN_MODE: "compiled-basic",
        VITE_URBAN_ENABLED: "false"
      })
    ).toMatchObject({
      mode: "compiled-basic",
      enabled: false,
      useCompiledTiles: false,
      useLandmarks: false
    });
  });
});
