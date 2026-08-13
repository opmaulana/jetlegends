import { semanticTileKey, type SemanticTileAddress } from "../semantic";
import type { WaterKind, WaterStateSample } from "./WaterStateField";

export interface SemanticWaterFeature {
  id: string;
  subtype?: string;
  class?: string;
  name?: string;
  isSalt?: boolean;
  intermittent?: boolean;
  level?: number;
  geometry:
    | { type: "Point"; latitude: number; longitude: number }
    | { type: "LineString"; coordinates: readonly { latitude: number; longitude: number }[] }
    | {
        type: "Polygon" | "MultiPolygon";
        polygons: readonly {
          outer: readonly { latitude: number; longitude: number }[];
          holes: readonly (readonly { latitude: number; longitude: number }[])[];
        }[];
      };
}

/** Overture water owns fine local geometry and ocean/coast mask semantics. */
export class SemanticWaterField {
  private readonly tiles = new Map<
    string,
    readonly { feature: SemanticWaterFeature; bounds: readonly [number, number, number, number] }[]
  >();
  private revisionValue = 0;

  install(address: SemanticTileAddress, features: readonly SemanticWaterFeature[]): void {
    this.tiles.set(
      semanticTileKey(address),
      features.map((feature) => ({ feature, bounds: featureBounds(feature) }))
    );
    this.revisionValue += 1;
  }

  remove(address: SemanticTileAddress): void {
    if (this.tiles.delete(semanticTileKey(address))) this.revisionValue += 1;
  }

  sampleAt(latitude: number, longitude: number): WaterStateSample | null {
    for (const tile of this.tiles.values())
      for (const { feature: water, bounds } of tile) {
        if (
          longitude < bounds[0] ||
          latitude < bounds[1] ||
          longitude > bounds[2] ||
          latitude > bounds[3]
        )
          continue;
        if (!contains(water, latitude, longitude)) continue;
        const kind = waterKind(water.subtype ?? water.class ?? "");
        return {
          wet: true,
          kind,
          surfaceElevationMeters: 0,
          depthMeters: 0,
          widthMeters: 0,
          flowDirectionRadians: 0,
          flowSpeedMetersPerSecond: 0,
          persistence: 1,
          confidence: 0.94,
          source: "semantic",
          waterIdentity: water.id,
          saltFreshContext: water.isSalt === true || kind === "ocean" ? "salt" : "fresh"
        };
      }
    return null;
  }

  get residentTileCount(): number {
    return this.tiles.size;
  }

  get revision(): number {
    return this.revisionValue;
  }
}

function featureBounds(
  feature: SemanticWaterFeature
): readonly [
  minimumLongitude: number,
  minimumLatitude: number,
  maximumLongitude: number,
  maximumLatitude: number
] {
  const points =
    feature.geometry.type === "Point"
      ? [feature.geometry]
      : feature.geometry.type === "LineString"
        ? feature.geometry.coordinates
        : feature.geometry.polygons.flatMap((polygon) => [polygon.outer, ...polygon.holes]).flat();
  let minimumLongitude = Infinity;
  let minimumLatitude = Infinity;
  let maximumLongitude = -Infinity;
  let maximumLatitude = -Infinity;
  for (const point of points) {
    minimumLongitude = Math.min(minimumLongitude, point.longitude);
    minimumLatitude = Math.min(minimumLatitude, point.latitude);
    maximumLongitude = Math.max(maximumLongitude, point.longitude);
    maximumLatitude = Math.max(maximumLatitude, point.latitude);
  }
  return [minimumLongitude, minimumLatitude, maximumLongitude, maximumLatitude];
}

function waterKind(value: string): WaterKind {
  const semantic = value.toLowerCase();
  if (/ocean|sea|lagoon|tidal/.test(semantic)) return "ocean";
  if (/reservoir/.test(semantic)) return "reservoir";
  if (/lake|pond/.test(semantic)) return "lake";
  if (/wetland|marsh|swamp/.test(semantic)) return "wetland";
  return "river";
}

function contains(feature: SemanticWaterFeature, latitude: number, longitude: number): boolean {
  if (feature.geometry.type === "Point") {
    return (
      Math.hypot(
        (feature.geometry.latitude - latitude) * 111_132,
        (feature.geometry.longitude - longitude) * 111_320 * Math.cos((latitude * Math.PI) / 180)
      ) < 40
    );
  }
  if (feature.geometry.type === "LineString") {
    const metresPerLongitude = 111_320 * Math.cos((latitude * Math.PI) / 180);
    for (let index = 1; index < feature.geometry.coordinates.length; index += 1) {
      const from = feature.geometry.coordinates[index - 1];
      const to = feature.geometry.coordinates[index];
      const ax = (from.longitude - longitude) * metresPerLongitude;
      const ay = (from.latitude - latitude) * 111_132;
      const bx = (to.longitude - longitude) * metresPerLongitude;
      const by = (to.latitude - latitude) * 111_132;
      const dx = bx - ax;
      const dy = by - ay;
      const fraction = Math.max(
        0,
        Math.min(1, -(ax * dx + ay * dy) / Math.max(1e-9, dx * dx + dy * dy))
      );
      if (Math.hypot(ax + dx * fraction, ay + dy * fraction) < 30) return true;
    }
    return false;
  }
  return feature.geometry.polygons.some(
    (polygon) =>
      ringContains(polygon.outer, latitude, longitude) &&
      !polygon.holes.some((hole) => ringContains(hole, latitude, longitude))
  );
}

function ringContains(
  ring: readonly { latitude: number; longitude: number }[],
  latitude: number,
  longitude: number
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (
      a.latitude > latitude !== b.latitude > latitude &&
      longitude <
        ((b.longitude - a.longitude) * (latitude - a.latitude)) / (b.latitude - a.latitude) +
          a.longitude
    )
      inside = !inside;
  }
  return inside;
}
