import type { GeoPoint, RoadClass, RoadGraphTile, RoadSegment } from "../roads/RoadGraph";
import type {
  BuildingArchetype,
  BuildingFootprint,
  BuildingGraphTile,
  BuildingPolygon,
  SemanticBuilding
} from "../buildings/BuildingGraph";
import type { SourceIdentity, SemanticTileEnvelope } from "./SemanticWorld";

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
  envelope: SemanticTileEnvelope<PlanetaryBuildingFeature>
): BuildingGraphTile[] {
  const buildings: SemanticBuilding[] = [];
  for (const feature of envelope.features ?? []) {
    const footprint = footprintFor(feature.geometry);
    if (!footprint || !feature.id) continue;
    buildings.push({
      id: String(feature.id),
      footprint,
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
              shape: (["flat", "gabled", "hipped", "pyramidal", "skillion"].includes(
                feature.roofShape
              )
                ? feature.roofShape
                : "flat") as "flat",
              ...(feature.roofMaterial ? { material: feature.roofMaterial } : {}),
              ...(feature.roofColor ? { color: feature.roofColor } : {})
            }
          }
        : {}),
      semanticConfidence: 0.7
    });
  }
  return [{ buildings, parts: [] }];
}
