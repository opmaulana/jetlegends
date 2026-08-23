import type { GeoPoint, RoadClass, RoadGraphTile, RoadSegment } from "../roads/RoadGraph";
import type {
  BuildingArchetype,
  BuildingFootprint,
  BuildingGraphTile,
  BuildingPolygon,
  SemanticBuilding,
  SemanticBuildingPart
} from "../buildings/BuildingGraph";
import type { SourceIdentity, SemanticTileEnvelope } from "./SemanticWorld";
import type { UrbanBuildingDescriptor, UrbanMode } from "../urban";

/**
 * Bind the planetary compiler's tile schema to the runtime graph schema.
 *
 * These are genuinely two different shapes, and the difference is structural
 * rather than cosmetic. The compiler emits one flat feature per Overture
 * identity, because ownership, coverage and de-duplication are all per-identity
 * facts. The runtime consumes graph tiles that carry `segments` and `connectors`
 * together, because activation, LOD and eviction are all per-tile operations.
 *
 * The regional Phase-4.2 packs hid this by baking the runtime shape at build
 * time — and by discarding every non-road transportation subtype while doing
 * so, which is why ferries never previously reached the renderer at all. The
 * global world keeps those identities, so the translation has to be explicit
 * and the ferry case has to be handled rather than silently dropped.
 */

const ROAD_CLASSES = new Set<RoadClass>([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "residential",
  "living_street",
  "unclassified",
  "service",
  "pedestrian",
  "footway",
  "steps",
  "path",
  "track",
  "cycleway",
  "bridleway",
  "unknown"
]);

/**
 * Transportation subtype, preserved from Overture.
 *
 * The renderer needs this to decide what a segment physically *is*. A ferry
 * route is a real transportation identity that belongs in the graph, but it is
 * a scheduled crossing over water — drawing it with road pavement would lay
 * asphalt across the English Channel.
 */
export type TransportSubtype = "road" | "rail" | "water" | "unknown";

export interface PlanetaryRoadFeature {
  id: string;
  kind?: string;
  subtype?: string | null;
  class?: string | null;
  subclass?: string | null;
  connectors?: readonly string[];
  surface?: string | null;
  geometry?: { type?: string; coordinates?: unknown } | null;
  source?: readonly SourceIdentity[];
  authoritative?: boolean;
}

export interface PlanetaryConnectorFeature {
  id: string;
  geometry?: { type?: string; coordinates?: unknown } | null;
}

export interface PlanetaryBuildingFeature {
  id: string;
  name?: string | null;
  names?: { primary?: string | null } | null;
  subtype?: string | null;
  class?: string | null;
  height?: number | null;
  minHeight?: number | null;
  numFloors?: number | null;
  roofShape?: string | null;
  roofMaterial?: string | null;
  roofColor?: string | null;
  facadeMaterial?: string | null;
  facadeColor?: string | null;
  geometry?: { type?: string; coordinates?: unknown } | null;
  source?: readonly SourceIdentity[];
  authoritative?: boolean;
  authorityTile?: string;
  hasParts?: boolean;
  parts?: readonly PlanetaryBuildingPartFeature[];
  urban?: UrbanBuildingDescriptor;
}

export interface PlanetaryBuildingPartFeature {
  id: string;
  buildingId?: string | null;
  height?: number | null;
  minHeight?: number | null;
  numFloors?: number | null;
  roofShape?: string | null;
  roofMaterial?: string | null;
  roofColor?: string | null;
  facadeMaterial?: string | null;
  facadeColor?: string | null;
  geometry?: { type?: string; coordinates?: unknown } | null;
  source?: readonly SourceIdentity[];
}

function transportSubtype(value: string | null | undefined): TransportSubtype {
  if (value === "road" || value === "rail" || value === "water") return value;
  return "unknown";
}

function lineGeometry(geometry: PlanetaryRoadFeature["geometry"]): GeoPoint[] | undefined {
  if (!geometry || geometry.type !== "LineString") return undefined;
  const coordinates = geometry.coordinates as [number, number, number?][] | undefined;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return undefined;
  const points: GeoPoint[] = [];
  for (const entry of coordinates) {
    const longitude = Number(entry?.[0]);
    const latitude = Number(entry?.[1]);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return undefined;
    const elevationMeters = Number(entry?.[2]);
    points.push(
      Number.isFinite(elevationMeters)
        ? { longitude, latitude, elevationMeters }
        : { longitude, latitude }
    );
  }
  return points.length >= 2 ? points : undefined;
}

function ring(input: unknown): GeoPoint[] | undefined {
  if (!Array.isArray(input) || input.length < 3) return undefined;
  const points: GeoPoint[] = [];
  for (const entry of input as [number, number][]) {
    const longitude = Number(entry?.[0]);
    const latitude = Number(entry?.[1]);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return undefined;
    points.push({ longitude, latitude });
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first.longitude !== last.longitude || first.latitude !== last.latitude) {
    points.push({ ...first });
  }
  return points.length >= 4 ? points : undefined;
}

function footprintFor(
  geometry: PlanetaryBuildingFeature["geometry"]
): BuildingFootprint | undefined {
  if (!geometry) return undefined;
  const build = (rings: unknown): BuildingPolygon | undefined => {
    if (!Array.isArray(rings) || rings.length === 0) return undefined;
    const outer = ring(rings[0]);
    if (!outer) return undefined;
    const holes = rings
      .slice(1)
      .map((hole) => ring(hole))
      .filter((hole): hole is GeoPoint[] => Boolean(hole));
    return holes.length > 0 ? { outer, holes } : { outer };
  };
  if (geometry.type === "Polygon") {
    const polygon = build(geometry.coordinates);
    return polygon ? { type: "Polygon", polygons: [polygon] } : undefined;
  }
  if (geometry.type === "MultiPolygon") {
    const polygons = (geometry.coordinates as unknown[] | undefined)
      ?.map(build)
      .filter((polygon): polygon is BuildingPolygon => Boolean(polygon));
    return polygons && polygons.length > 0 ? { type: "MultiPolygon", polygons } : undefined;
  }
  return undefined;
}

/** Mirrors the Phase-4.2 pack builder so both generations agree on archetype. */
function archetypeFor(value: string | null | undefined): BuildingArchetype {
  const text = String(value ?? "").toLowerCase();
  const table: Record<string, readonly string[]> = {
    residential: ["house", "residential", "apartment"],
    office: ["office", "commercial"],
    hotel: ["hotel"],
    retail: ["retail", "shop"],
    industrial: ["industrial", "factory"],
    warehouse: ["warehouse", "hangar"],
    hospital: ["hospital", "clinic"],
    education: ["school", "university"],
    transport: ["terminal", "station"],
    religious: ["church", "mosque", "temple"],
    civic: ["civic", "government"]
  };
  for (const [type, words] of Object.entries(table)) {
    if (words.some((word) => text.includes(word))) return type as BuildingArchetype;
  }
  return "unknown";
}

function isCompiledUrbanDescriptor(
  value: unknown,
  sourceId: string
): value is UrbanBuildingDescriptor {
  if (!value || typeof value !== "object") return false;
  const descriptor = value as Partial<UrbanBuildingDescriptor>;
  const finiteFields = [
    descriptor.longitude,
    descriptor.latitude,
    descriptor.heightMeters,
    descriptor.footprintWidthMeters,
    descriptor.footprintDepthMeters,
    descriptor.headingRadians,
    descriptor.footprintAreaSquareMeters,
    descriptor.importance,
    descriptor.facadeSeed,
    descriptor.windowSeed,
    descriptor.detailSeed
  ];
  return (
    descriptor.descriptorVersion === 1 &&
    descriptor.sourceId === sourceId &&
    finiteFields.every(Number.isFinite) &&
    typeof descriptor.buildingClass === "string" &&
    typeof descriptor.morphology === "string" &&
    typeof descriptor.archetype === "string" &&
    typeof descriptor.geometryPath === "string" &&
    ["simple", "irregular", "courtyard", "multipart"].includes(String(descriptor.footprintClass)) &&
    Number.isInteger(descriptor.variant) &&
    Number.isInteger(descriptor.materialProfile) &&
    Number.isInteger(descriptor.facadeProfile) &&
    Number.isInteger(descriptor.roofProfile) &&
    Number.isInteger(descriptor.districtProfile) &&
    Number.isInteger(descriptor.flags)
  );
}

function assertCompiledUrbanFeatures(
  features: readonly PlanetaryBuildingFeature[],
  address: SemanticTileEnvelope<PlanetaryBuildingFeature>["address"]
): void {
  const currentTile = `${address.z}/${address.x}/${address.y}`;
  for (const feature of features) {
    const id = String(feature.id ?? "");
    if (
      !id ||
      typeof feature.authoritative !== "boolean" ||
      !/^\d+\/\d+\/\d+$/.test(feature.authorityTile ?? "") ||
      feature.authoritative !== (feature.authorityTile === currentTile) ||
      !isCompiledUrbanDescriptor(feature.urban, id)
    ) {
      throw new Error(`Invalid compiled-urban building feature ${id || "<missing-id>"}.`);
    }
    for (const part of feature.parts ?? []) {
      if (!part.id || String(part.buildingId ?? "") !== id) {
        throw new Error(`Invalid compiled-urban part on building ${id}.`);
      }
    }
  }
}

/**
 * One graph tile per planetary roads envelope.
 *
 * Coverage fragments (`authoritative: false`) are kept: they are the parts of a
 * segment that physically cross into this tile, and dropping them would leave a
 * visible gap at every tile boundary. Identity de-duplication is the object
 * store's job — exactly one tile owns each id — so the graph never sees the same
 * identity twice from two authoritative tiles.
 */
export function adaptPlanetaryRoadTile(
  envelope: SemanticTileEnvelope<PlanetaryRoadFeature> & {
    connectors?: readonly PlanetaryConnectorFeature[];
  }
): RoadGraphTile[] {
  const segments: RoadSegment[] = [];
  for (const feature of envelope.features ?? []) {
    const geometry = lineGeometry(feature.geometry);
    if (!geometry || !feature.id) continue;
    const roadClass = ROAD_CLASSES.has(feature.class as RoadClass)
      ? (feature.class as RoadClass)
      : "unknown";
    segments.push({
      id: String(feature.id),
      geometry,
      roadClass,
      transportSubtype: transportSubtype(feature.subtype),
      sourceIds: feature.source ?? [],
      // The planetary schema references connectors by id without an `at`
      // position. Topology is preserved; the offset is simply not published.
      connectorRefs: (feature.connectors ?? []).map((connectorId) => ({
        connectorId: String(connectorId),
        at: Number.NaN
      })),
      ...(feature.surface ? { surfaceRules: [{ value: feature.surface }] } : {}),
      widthConfidence: "inferred-class"
    } as RoadSegment);
  }

  const connectors = (envelope.connectors ?? [])
    .map((connector) => {
      const coordinates = connector.geometry?.coordinates as [number, number] | undefined;
      if (!connector.id || !Array.isArray(coordinates)) return undefined;
      const longitude = Number(coordinates[0]);
      const latitude = Number(coordinates[1]);
      if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return undefined;
      return { id: String(connector.id), longitude, latitude };
    })
    .filter((connector): connector is NonNullable<typeof connector> => Boolean(connector));

  return [{ segments, connectors }];
}

export function adaptPlanetaryBuildingTile(
  envelope: SemanticTileEnvelope<PlanetaryBuildingFeature>,
  options: { urbanMode?: UrbanMode } = {}
): BuildingGraphTile[] {
  const buildings: SemanticBuilding[] = [];
  const parts: SemanticBuildingPart[] = [];
  const compiledBasic = (options.urbanMode ?? "legacy") !== "legacy";
  if (
    compiledBasic &&
    (envelope.urbanCompilerVersion !== "u1" || envelope.urbanMode !== "compiled-basic")
  ) {
    throw new Error("Compiled-urban runtime received an unmarked or incompatible building tile.");
  }
  if (compiledBasic) assertCompiledUrbanFeatures(envelope.features ?? [], envelope.address);
  for (const feature of envelope.features ?? []) {
    const footprint = footprintFor(feature.geometry);
    if (!footprint || !feature.id) {
      if (compiledBasic) {
        throw new Error(
          `Invalid compiled-urban footprint on building ${String(feature.id ?? "<missing-id>")}.`
        );
      }
      continue;
    }
    const name = String(feature.name ?? feature.names?.primary ?? "").trim();
    const buildingParts = compiledBasic
      ? (feature.parts ?? [])
          .map((part): SemanticBuildingPart | undefined => {
            const partFootprint = footprintFor(part.geometry);
            if (!part.id || !partFootprint) {
              throw new Error(`Invalid compiled-urban footprint on part ${String(part.id)}.`);
            }
            return {
              id: String(part.id),
              buildingId: String(part.buildingId ?? feature.id),
              footprint: partFootprint,
              sources: part.source ?? feature.source ?? [],
              ...(Number.isFinite(part.height) && (part.height as number) >= 0
                ? { heightMeters: part.height as number }
                : {}),
              ...(Number.isInteger(part.numFloors) && (part.numFloors as number) > 0
                ? { numFloors: part.numFloors as number }
                : {}),
              ...(Number.isFinite(part.minHeight) && (part.minHeight as number) >= 0
                ? { minHeightMeters: part.minHeight as number }
                : {}),
              ...(part.facadeMaterial ? { facadeMaterial: part.facadeMaterial } : {}),
              ...(part.facadeColor ? { facadeColor: part.facadeColor } : {}),
              ...(part.roofShape
                ? {
                    roof: {
                      shape: supportedRoofShape(part.roofShape),
                      ...(part.roofMaterial ? { material: part.roofMaterial } : {}),
                      ...(part.roofColor ? { color: part.roofColor } : {})
                    }
                  }
                : {})
            };
          })
          .filter((part): part is SemanticBuildingPart => Boolean(part))
      : [];
    parts.push(...buildingParts);
    buildings.push({
      id: String(feature.id),
      ...(compiledBasic && name ? { name } : {}),
      footprint,
      ...(buildingParts.length > 0 ? { parts: buildingParts } : {}),
      sources: feature.source ?? [],
      ...(feature.subtype ? { subtype: feature.subtype } : {}),
      ...(feature.class ? { buildingClass: feature.class, rawClass: feature.class } : {}),
      archetype: archetypeFor(feature.class ?? feature.subtype),
      ...(Number.isFinite(feature.height) && (feature.height as number) >= 0
        ? { heightMeters: feature.height as number }
        : {}),
      ...(Number.isInteger(feature.numFloors) && (feature.numFloors as number) > 0
        ? { numFloors: feature.numFloors as number }
        : {}),
      ...(Number.isFinite(feature.minHeight) && (feature.minHeight as number) >= 0
        ? { minHeightMeters: feature.minHeight as number }
        : {}),
      ...(feature.facadeMaterial ? { facadeMaterial: feature.facadeMaterial } : {}),
      ...(feature.facadeColor ? { facadeColor: feature.facadeColor } : {}),
      ...(feature.roofShape
        ? {
            roof: {
              shape: supportedRoofShape(feature.roofShape),
              ...(feature.roofMaterial ? { material: feature.roofMaterial } : {}),
              ...(feature.roofColor ? { color: feature.roofColor } : {})
            }
          }
        : {}),
      ...(compiledBasic && feature.authoritative !== undefined
        ? { authoritative: feature.authoritative }
        : {}),
      ...(compiledBasic && feature.authorityTile ? { authorityTile: feature.authorityTile } : {}),
      ...(compiledBasic && feature.hasParts !== undefined ? { hasParts: feature.hasParts } : {}),
      ...(compiledBasic && feature.urban?.descriptorVersion === 1 ? { urban: feature.urban } : {}),
      semanticConfidence: 0.7
    });
  }
  return [
    {
      buildings,
      parts,
      ...(compiledBasic
        ? { compiledUrban: { compilerVersion: "u1" as const, mode: "compiled-basic" as const } }
        : {})
    }
  ];
}

function supportedRoofShape(
  value: string
): "flat" | "gabled" | "hipped" | "pyramidal" | "skillion" {
  return ["flat", "gabled", "hipped", "pyramidal", "skillion"].includes(value)
    ? (value as "flat" | "gabled" | "hipped" | "pyramidal" | "skillion")
    : "flat";
}
