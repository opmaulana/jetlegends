import {
  classifyUrbanMorphology,
  measureUrbanFootprint,
  urbanBuildingHeight,
  urbanBuildingUseClass
} from "./UrbanMorphology.mjs";
import { defaultLandmarkRegistry } from "./LandmarkRegistry.mjs";
import { selectUrbanGeometryArchetype } from "./UrbanArchetypes.mjs";
import { stableUrbanSeed, urbanChannelSeed, urbanDistrictSeed, urbanUnit } from "./UrbanSeeds.mjs";

export const URBAN_DESCRIPTOR_VERSION = 1;

export const URBAN_DESCRIPTOR_FLAGS = Object.freeze({
  AUTHORITATIVE_FOOTPRINT: 1 << 0,
  AUTHORITATIVE_HEIGHT: 1 << 1,
  HAS_PARTS: 1 << 2,
  EXACT_FOOTPRINT: 1 << 3,
  LANDMARK: 1 << 4,
  GENERATED_FALLBACK: 1 << 5,
  NAMED: 1 << 6,
  TERRAIN_GROUNDED: 1 << 7
});

const MATERIAL_CODES = Object.freeze({
  stone: 0,
  stucco: 1,
  brick: 2,
  glass: 3,
  concrete: 4,
  metal: 5,
  timber: 6
});

const ROOF_CODES = Object.freeze({ flat: 0, gabled: 1, hipped: 2, pyramidal: 3, skillion: 4 });

const FACADE_CODES = Object.freeze({
  residential: 0,
  office: 1,
  hotel: 2,
  industrial: 3,
  warehouse: 3,
  retail: 4,
  "mixed-use": 5,
  civic: 6,
  hospital: 6,
  education: 6,
  transport: 7,
  agricultural: 3,
  religious: 6,
  utility: 3,
  unknown: 0
});

function sourceList(building) {
  const value = building?.sources ?? building?.source ?? [];
  return Array.isArray(value) ? value : [value];
}

function isGenerated(building) {
  return sourceList(building).some((source) =>
    String(source?.dataset ?? "")
      .toLowerCase()
      .includes("synthetic fallback")
  );
}

function roofShape(building, morphology, roll) {
  const explicit = building?.roof?.shape ?? building?.roofShape ?? building?.roof_shape;
  if (ROOF_CODES[explicit] !== undefined) return explicit;
  if (morphology.includes("tower") || morphology === "supertall" || morphology === "slab") {
    return "flat";
  }
  return roll < 0.5 ? "gabled" : roll < 0.72 ? "hipped" : roll < 0.86 ? "flat" : "skillion";
}

function materialProfile(building, useClass, districtRoll) {
  const explicit = String(
    building?.facadeMaterial ?? building?.facade_material ?? ""
  ).toLowerCase();
  const direct = Object.entries(MATERIAL_CODES).find(([name]) => explicit.includes(name));
  if (direct) return direct[1];
  if (["warehouse", "industrial", "agricultural", "utility"].includes(useClass)) {
    return districtRoll < 0.58 ? MATERIAL_CODES.metal : MATERIAL_CODES.concrete;
  }
  if (useClass === "office")
    return districtRoll < 0.55 ? MATERIAL_CODES.glass : MATERIAL_CODES.concrete;
  if (districtRoll < 0.26) return MATERIAL_CODES.brick;
  if (districtRoll < 0.5) return MATERIAL_CODES.stucco;
  if (districtRoll < 0.76) return MATERIAL_CODES.concrete;
  if (districtRoll < 0.9) return MATERIAL_CODES.stone;
  return MATERIAL_CODES.glass;
}

function footprintClass(metrics, parts) {
  if (parts.length > 1 || metrics.polygonCount > 1) return "multipart";
  if (metrics.holeCount > 0) return "courtyard";
  return metrics.vertexCount <= 7 && metrics.envelopeFill >= 0.9 ? "simple" : "irregular";
}

export function describeUrbanBuilding(building, options = {}) {
  const metrics = measureUrbanFootprint(building);
  const landmarkRegistry = options.landmarkRegistry ?? defaultLandmarkRegistry;
  const landmark = options.useLandmarks === false ? undefined : landmarkRegistry.match(building);
  const morphology = classifyUrbanMorphology(building, metrics, {
    landmark: Boolean(landmark),
    localSkylinePercentile: options.localSkylinePercentile
  });
  const archetype = selectUrbanGeometryArchetype(building, morphology, metrics, landmark);
  const useClass = urbanBuildingUseClass(building);
  const heightMeters = urbanBuildingHeight(building);
  const sourceId = String(building?.id ?? "");
  const districtSeed = urbanDistrictSeed(metrics.longitude, metrics.latitude);
  const districtRoll = urbanUnit(districtSeed);
  const parts = building?.parts ?? [];
  const baseHeight = Number(building?.baseHeightMeters ?? building?.baseElevationMeters);
  const authoritativeHeight = Number(building?.heightMeters ?? building?.height) > 0;
  const exact = archetype === "source-exact";
  const generated = isGenerated(building);
  let flags = generated ? 0 : URBAN_DESCRIPTOR_FLAGS.AUTHORITATIVE_FOOTPRINT;
  if (authoritativeHeight && !generated) flags |= URBAN_DESCRIPTOR_FLAGS.AUTHORITATIVE_HEIGHT;
  if (parts.length > 0 || building?.hasParts === true) flags |= URBAN_DESCRIPTOR_FLAGS.HAS_PARTS;
  if (exact) flags |= URBAN_DESCRIPTOR_FLAGS.EXACT_FOOTPRINT;
  if (landmark) flags |= URBAN_DESCRIPTOR_FLAGS.LANDMARK;
  if (generated) flags |= URBAN_DESCRIPTOR_FLAGS.GENERATED_FALLBACK;
  if (building?.name ?? building?.names?.primary) flags |= URBAN_DESCRIPTOR_FLAGS.NAMED;
  if (Number.isFinite(baseHeight)) flags |= URBAN_DESCRIPTOR_FLAGS.TERRAIN_GROUNDED;
  const roof = roofShape(
    building,
    morphology,
    urbanUnit(stableUrbanSeed(`${sourceId}:roof:${districtSeed}`))
  );
  const importance = landmark
    ? 255
    : Math.max(0, Math.min(254, Math.round(30 + Math.log2(Math.max(1, heightMeters)) * 24)));
  return {
    descriptorVersion: URBAN_DESCRIPTOR_VERSION,
    sourceId,
    longitude: metrics.longitude,
    latitude: metrics.latitude,
    ...(Number.isFinite(baseHeight) ? { baseHeightMeters: baseHeight } : {}),
    heightMeters,
    footprintWidthMeters: metrics.widthMeters,
    footprintDepthMeters: metrics.depthMeters,
    headingRadians: metrics.headingRadians,
    footprintAreaSquareMeters: metrics.areaSquareMeters,
    footprintClass: footprintClass(metrics, parts),
    buildingClass: useClass,
    morphology,
    archetype,
    geometryPath: landmark ? "landmark" : exact ? "exact-footprint" : "instanced",
    variant: stableUrbanSeed(`${sourceId}:variant`) % 8,
    materialProfile: materialProfile(building, useClass, districtRoll),
    facadeProfile: FACADE_CODES[useClass] ?? FACADE_CODES.unknown,
    roofProfile: ROOF_CODES[roof] ?? ROOF_CODES.flat,
    districtProfile: districtSeed & 0xffff,
    importance,
    facadeSeed: urbanChannelSeed(sourceId, `facade:${districtSeed}`),
    windowSeed: urbanChannelSeed(sourceId, "windows"),
    detailSeed: urbanChannelSeed(sourceId, "details"),
    flags,
    ...(landmark
      ? {
          landmark: {
            canonicalId: landmark.definition.canonicalId,
            name: landmark.definition.name,
            renderPolicy: landmark.definition.renderPolicy,
            confidence: landmark.confidence,
            matchMethod: landmark.matchMethod,
            exclusionRadiusMeters: landmark.definition.exclusionRadiusMeters,
            maxVisibleDistanceMeters: landmark.definition.maxVisibleDistanceMeters
          }
        }
      : {})
  };
}
