import type { SourceIdentity } from "../semantic";

export interface GeoPoint {
  longitude: number;
  latitude: number;
  elevationMeters?: number;
}

export type RoadClass =
  | "motorway"
  | "trunk"
  | "primary"
  | "secondary"
  | "tertiary"
  | "residential"
  | "living_street"
  | "unclassified"
  | "service"
  | "pedestrian"
  | "footway"
  | "steps"
  | "path"
  | "track"
  | "cycleway"
  | "bridleway"
  | "unknown";

export type RoadSurface =
  | "asphalt"
  | "concrete"
  | "paved"
  | "gravel"
  | "dirt"
  | "paving_stones"
  | "metal"
  | "unknown";

export type RoadFlag =
  | "bridge"
  | "link"
  | "tunnel"
  | "construction"
  | "abandoned"
  | "covered"
  | "indoor";

export interface LinearRule<T> {
  value: T;
  between?: readonly [number, number];
}

export interface RoadConnectorReference {
  connectorId: string;
  at: number;
}

export interface RoadSpeedRule extends LinearRule<number> {
  unit: string;
  kind: "maximum" | "minimum";
  variable?: boolean;
  when?: unknown;
}

export interface RoadAccessRule extends LinearRule<string> {
  when?: unknown;
}

export interface RoadSegment {
  id: string;
  geometry: readonly GeoPoint[];
  roadClass: RoadClass;
  sourceIds: readonly SourceIdentity[];
  connectorRefs: readonly RoadConnectorReference[];
  widthRules?: readonly LinearRule<number>[];
  surfaceRules?: readonly LinearRule<RoadSurface>[];
  speedRules?: readonly RoadSpeedRule[];
  accessRules?: readonly RoadAccessRule[];
  flagRules?: readonly LinearRule<readonly RoadFlag[]>[];
  levelRules?: readonly LinearRule<number>[];
  direction?: "forward" | "backward" | "both" | "unknown";
  /**
   * Overture transportation subtype. Absent on the Phase-4.2 regional packs,
   * which only ever contained `road`. Present on the global world, where rail
   * and water (ferry) identities are preserved rather than discarded — the
   * renderer must consult this before drawing pavement.
   */
  transportSubtype?: "road" | "rail" | "water" | "unknown";
  name?: string;
  widthConfidence: "source" | "inferred-class" | "inferred-context";
}

export interface RoadConnector {
  id: string;
  longitude: number;
  latitude: number;
}

export interface RoadGraphTile {
  segments: readonly RoadSegment[];
  connectors: readonly RoadConnector[];
}

/** Total over untrusted input: a malformed record is rejected, never thrown on. */
export function isRoadSegment(segment: RoadSegment): boolean {
  if (!segment || typeof segment !== "object") return false;
  return (
    typeof segment.id === "string" &&
    segment.id.length > 0 &&
    Array.isArray(segment.geometry) &&
    Array.isArray(segment.connectorRefs) &&
    segment.geometry.length >= 2 &&
    segment.geometry.every(
      (point) =>
        !!point &&
        Number.isFinite(point.latitude) &&
        Number.isFinite(point.longitude) &&
        point.latitude >= -90 &&
        point.latitude <= 90 &&
        point.longitude >= -180 &&
        point.longitude <= 180
    ) &&
    ROAD_CLASSES.has(segment.roadClass) &&
    (segment.widthRules === undefined ||
      (Array.isArray(segment.widthRules) && segment.widthRules.every((rule) => rule?.value > 0)))
  );
}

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

/** Active, provider-neutral topology assembled from streamed tiles. */
export class RoadGraph {
  private readonly tileSegments = new Map<string, readonly RoadSegment[]>();
  private readonly tileConnectors = new Map<string, readonly RoadConnector[]>();
  private readonly segmentIndex = new Map<string, RoadSegment>();
  private readonly connectorIndex = new Map<string, RoadConnector>();
  private readonly adjacency = new Map<string, Set<string>>();

  activateTile(key: string, tile: RoadGraphTile): void {
    this.deactivateTile(key);
    const segments = tile.segments.filter(isRoadSegment);
    this.tileSegments.set(key, segments);
    this.tileConnectors.set(key, tile.connectors);
    for (const connector of tile.connectors) this.connectorIndex.set(connector.id, connector);
    for (const segment of segments) {
      this.segmentIndex.set(segment.id, segment);
      for (const reference of segment.connectorRefs) {
        const connected = this.adjacency.get(reference.connectorId) ?? new Set<string>();
        connected.add(segment.id);
        this.adjacency.set(reference.connectorId, connected);
      }
    }
  }

  deactivateTile(key: string): void {
    const segments = this.tileSegments.get(key) ?? [];
    for (const segment of segments) {
      this.segmentIndex.delete(segment.id);
      for (const reference of segment.connectorRefs) {
        const connected = this.adjacency.get(reference.connectorId);
        connected?.delete(segment.id);
        if (connected?.size === 0) this.adjacency.delete(reference.connectorId);
      }
    }
    for (const connector of this.tileConnectors.get(key) ?? []) {
      this.connectorIndex.delete(connector.id);
    }
    this.tileSegments.delete(key);
    this.tileConnectors.delete(key);
  }

  connectedSegments(connectorId: string): readonly RoadSegment[] {
    return [...(this.adjacency.get(connectorId) ?? [])]
      .map((id) => this.segmentIndex.get(id))
      .filter((segment): segment is RoadSegment => segment !== undefined);
  }

  get segmentCount(): number {
    return this.segmentIndex.size;
  }
  get connectorCount(): number {
    return this.connectorIndex.size;
  }
}
