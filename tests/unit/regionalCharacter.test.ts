import { describe, expect, it } from "vitest";
import { buildingGrammar } from "../../src/world/character/BuildingGrammar";
import { profileFromSignals } from "../../src/world/character/RegionalCharacterField";
import type { SemanticBuilding } from "../../src/world/buildings";

const building: SemanticBuilding = {
  id: "regional-fixture-1",
  footprint: {
    type: "Polygon",
    polygons: [
      {
        outer: [
          { latitude: 0, longitude: 0 },
          { latitude: 0, longitude: 0.001 },
          { latitude: 0.001, longitude: 0.001 },
          { latitude: 0.001, longitude: 0 },
          { latitude: 0, longitude: 0 }
        ]
      }
    ]
  },
  sources: [{ dataset: "fixture" }],
  archetype: "residential",
  semanticConfidence: 0.8
};

describe("regional civilization character", () => {
  it("derives style from measurable signals without city-name rules", () => {
    const profile = profileFromSignals(
      {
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
      },
      ["GHSL fixture", "WorldCover fixture"]
    );
    expect(profile.materialWeights.stucco).toBeGreaterThan(profile.materialWeights.timber);
    expect(profile.roofWeights.flat).toBeGreaterThan(profile.roofWeights.gabled);
    expect(profile.density).toBeGreaterThan(0.6);
    expect(profile.id).not.toMatch(/city|country/i);
    expect(buildingGrammar(building, profile)).toEqual(
      buildingGrammar(structuredClone(building), profile)
    );
  });

  it.each([
    ["port", { portEvidence: 0.95, industrialLandFraction: 0.7 }],
    ["tank-storage", { tankStorageEvidence: 0.95, industrialLandFraction: 0.7 }],
    ["village", { villageEvidence: 0.95, industrialLandFraction: 0 }],
    ["resort", { resortEvidence: 0.95, industrialLandFraction: 0 }],
    ["civic", { civicEvidence: 0.95, industrialLandFraction: 0 }],
    ["commercial", { commercialEvidence: 0.95, industrialLandFraction: 0 }],
    ["airport", { airportEvidence: 0.95, industrialLandFraction: 0 }],
    ["park", { parkEvidence: 0.95, industrialLandFraction: 0 }]
  ] as const)("classifies %s from semantic evidence", (district, overrides) => {
    const signals = {
      meanAnnualTemperatureCelsius: 15,
      annualPrecipitationMillimeters: 900,
      elevationMeters: 10,
      terrainRuggedness: 0.05,
      populationDensityPerSquareKilometer: district === "village" ? 80 : 2_000,
      builtAreaFraction: district === "village" ? 0.08 : 0.45,
      nightLightIntensity: 0.3,
      treeCoverFraction: district === "park" ? 0.8 : 0.15,
      aridLandFraction: 0.05,
      industrialLandFraction: 0,
      roadIntersectionDensity: 0.2,
      distanceToCoastMeters: 2_000,
      distanceToRiverMeters: 1_000,
      sourceConfidence: 0.9
    };
    Object.assign(signals, overrides);
    const profile = profileFromSignals(signals, ["Overture evidence"]);
    expect(profile.primaryDistrict).toBe(district);
  });

  it("only enables tank grammar from explicit tank-storage evidence", () => {
    const base = {
      meanAnnualTemperatureCelsius: 15,
      annualPrecipitationMillimeters: 900,
      elevationMeters: 10,
      terrainRuggedness: 0.05,
      populationDensityPerSquareKilometer: 500,
      builtAreaFraction: 0.5,
      nightLightIntensity: 0.3,
      treeCoverFraction: 0.05,
      aridLandFraction: 0,
      industrialLandFraction: 0.9,
      roadIntersectionDensity: 0.2,
      distanceToCoastMeters: 1_000,
      distanceToRiverMeters: 1_000,
      sourceConfidence: 0.9
    };
    expect(
      buildingGrammar(building, profileFromSignals(base, ["industrial"])).tankGroupProbability
    ).toBe(0);
    expect(
      buildingGrammar(building, profileFromSignals({ ...base, tankStorageEvidence: 1 }, ["tank"]))
        .tankGroupProbability
    ).toBeGreaterThan(0.9);
  });
});
