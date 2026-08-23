/** Shape classification. BuildingArchetype remains the semantic use/occupancy class. */
export type UrbanMorphology =
  | "detached-lowrise"
  | "row-building"
  | "perimeter-block"
  | "courtyard"
  | "slab"
  | "warehouse"
  | "podium"
  | "podium-tower"
  | "point-tower"
  | "office-tower"
  | "setback-tower"
  | "supertall"
  | "civic"
  | "industrial"
  | "hotel"
  | "mixed-use"
  | "landmark";

/** Bounded reusable silhouette family; never a per-building mesh identity. */
export type UrbanGeometryArchetype =
  | "source-exact"
  | "lowrise-gabled"
  | "row"
  | "perimeter"
  | "warehouse"
  | "slab"
  | "podium-tower"
  | "setback-tower"
  | "tapered-tower"
  | "cylindrical-tower"
  | "crowned-tower"
  | "civic";

export type UrbanGeometryPath = "instanced" | "exact-footprint" | "landmark";

export type LandmarkRenderPolicy =
  | "SOURCE_GEOMETRY"
  | "AUTHORED_MODEL"
  | "SPECIAL_PROCEDURAL"
  | "EXTERNAL_TILESET";

export type LandmarkMatchMethod = "source-id" | "name-coordinate" | "geometry-coordinate";

export interface LandmarkDefinition {
  canonicalId: string;
  sourceIds?: readonly string[];
  name: string;
  aliases?: readonly string[];
  longitude: number;
  latitude: number;
  matchRadiusMeters: number;
  asset?: string;
  renderPolicy: LandmarkRenderPolicy;
  exclusionRadiusMeters: number;
  importance: number;
  maxVisibleDistanceMeters: number;
  expectedHeightMeters?: number;
  heightToleranceRatio?: number;
  footprintAreaRangeSquareMeters?: readonly [number, number];
}

export interface UrbanFootprintMetrics {
  longitude: number;
  latitude: number;
  areaSquareMeters: number;
  perimeterMeters: number;
  widthMeters: number;
  depthMeters: number;
  headingRadians: number;
  aspectRatio: number;
  compactness: number;
  envelopeFill: number;
  polygonCount: number;
  holeCount: number;
  vertexCount: number;
}

export interface LandmarkDescriptor {
  canonicalId: string;
  name: string;
  renderPolicy: LandmarkRenderPolicy;
  confidence: number;
  matchMethod: LandmarkMatchMethod;
  exclusionRadiusMeters: number;
  maxVisibleDistanceMeters: number;
}

/**
 * Semantic compiler output. A later JLUB codec can quantize this without changing
 * the source-of-truth BuildingGraph contract.
 */
export interface UrbanBuildingDescriptor {
  descriptorVersion: 1;
  sourceId: string;
  longitude: number;
  latitude: number;
  baseHeightMeters?: number;
  heightMeters: number;
  footprintWidthMeters: number;
  footprintDepthMeters: number;
  headingRadians: number;
  footprintAreaSquareMeters: number;
  footprintClass: "simple" | "irregular" | "courtyard" | "multipart";
  buildingClass: string;
  morphology: UrbanMorphology;
  archetype: UrbanGeometryArchetype;
  geometryPath: UrbanGeometryPath;
  variant: number;
  materialProfile: number;
  facadeProfile: number;
  roofProfile: number;
  districtProfile: number;
  importance: number;
  facadeSeed: number;
  windowSeed: number;
  detailSeed: number;
  flags: number;
  landmark?: LandmarkDescriptor;
}

export type UrbanMode = "legacy" | "compiled-basic" | "archetypes" | "full";

export interface UrbanConfig {
  mode: UrbanMode;
  enabled: boolean;
  useCompiledTiles: boolean;
  useArchetypes: boolean;
  useExactFootprints: boolean;
  useRooftopDetails: boolean;
  useNightFacades: boolean;
  useSigns: boolean;
  useLandmarks: boolean;
  useRegionalProfiles: boolean;
}
