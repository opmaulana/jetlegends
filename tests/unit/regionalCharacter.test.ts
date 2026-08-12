import { describe, expect, it } from "vitest";
import { buildingGrammar } from "../../src/world/character/BuildingGrammar";
import { profileFromSignals } from "../../src/world/character/RegionalCharacterField";
import type { SemanticBuilding } from "../../src/world/buildings";

const building: SemanticBuilding = {
  id: "regional-fixture-1",
  footprint: { type: "Polygon", polygons: [{ outer: [
    { latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.001 },
    { latitude: 0.001, longitude: 0.001 }, { latitude: 0.001, longitude: 0 },
    { latitude: 0, longitude: 0 }
  ] }] },
  sources: [{ dataset: "fixture" }],
  archetype: "residential",
  semanticConfidence: 0.8
};

describe("regional civilization character", () => {
  it("derives style from measurable signals without city-name rules", () => {
    const profile = profileFromSignals({
      meanAnnualTemperatureCelsius: 31,
      annualPrecipitationMillimeters: 280,
      elevationMeters: 120,
      terrainRuggedness: 0.15,
      populationDensityPerSquareKilometer: 7_000,
      builtAreaFraction: 0.72,
      nightLightIntensity: 0.78,
      treeCoverFraction: 0.06,
      aridLandFraction: 0.8,
      industrialLandFraction: 0.18,
      roadIntersectionDensity: 0.7,
      distanceToCoastMeters: 8_000,
      distanceToRiverMeters: 3_000,
      sourceConfidence: 0.9
    }, ["GHSL fixture", "WorldCover fixture"]);
    expect(profile.materialWeights.stucco).toBeGreaterThan(profile.materialWeights.timber);
    expect(profile.roofWeights.flat).toBeGreaterThan(profile.roofWeights.gabled);
    expect(profile.density).toBeGreaterThan(0.6);
    expect(profile.id).not.toMatch(/city|country/i);
    expect(buildingGrammar(building, profile)).toEqual(buildingGrammar(structuredClone(building), profile));
  });
});
