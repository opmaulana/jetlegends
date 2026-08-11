import * as THREE from "three";
import type { BuildingPolygon, SemanticBuilding } from "./BuildingGraph";
import {
  inferBuildingDimensions,
  normalizeBuildingFootprint,
  resolveRoof
} from "./BuildingSemantics";

export interface ProceduralBuildingVertexData {
  positions: Float32Array;
  normals: Float32Array;
  facadeCoordinates: Float32Array;
  featureIds: Float32Array;
  indices: Uint32Array;
  heightMeters: number;
  minHeightMeters: number;
}

export interface SimpleBuildingFit {
  simple: boolean;
  centerEastMeters: number;
  centerNorthMeters: number;
  widthMeters: number;
  depthMeters: number;
  headingRadians: number;
  errorRatio: number;
}

interface LocalPoint {
  x: number;
  y: number;
}

function localize(polygon: BuildingPolygon): { outer: LocalPoint[]; holes: LocalPoint[][] } {
  const origin = polygon.outer[0];
  const cosLat = Math.cos((origin.latitude * Math.PI) / 180);
  const convert = (point: { latitude: number; longitude: number }): LocalPoint => ({
    x: (point.longitude - origin.longitude) * 111_320 * cosLat,
    y: (point.latitude - origin.latitude) * 110_540
  });
  return {
    outer: polygon.outer.slice(0, -1).map(convert),
    holes: (polygon.holes ?? []).map((ring) => ring.slice(0, -1).map(convert))
  };
}

export function fitSimpleBuilding(building: SemanticBuilding): SimpleBuildingFit {
  const footprint = normalizeBuildingFootprint(building.footprint);
  if (!footprint || footprint.polygons.length !== 1 || footprint.polygons[0].holes?.length) {
    return {
      simple: false,
      centerEastMeters: 0,
      centerNorthMeters: 0,
      widthMeters: 0,
      depthMeters: 0,
      headingRadians: 0,
      errorRatio: 1
    };
  }
  const points = localize(footprint.polygons[0]).outer;
  if (points.length < 4 || points.length > 6) {
    return {
      simple: false,
      centerEastMeters: 0,
      centerNorthMeters: 0,
      widthMeters: 0,
      depthMeters: 0,
      headingRadians: 0,
      errorRatio: 1
    };
  }
  const longest = points
    .map((point, index) => {
      const next = points[(index + 1) % points.length];
      return { index, length: Math.hypot(next.x - point.x, next.y - point.y) };
    })
    .sort((a, b) => b.length - a.length)[0];
  const start = points[longest.index];
  const end = points[(longest.index + 1) % points.length];
  const heading = Math.atan2(end.y - start.y, end.x - start.x);
  const cos = Math.cos(-heading);
  const sin = Math.sin(-heading);
  const rotated = points.map((point) => ({
    x: point.x * cos - point.y * sin,
    y: point.x * sin + point.y * cos
  }));
  const minX = Math.min(...rotated.map((point) => point.x));
  const maxX = Math.max(...rotated.map((point) => point.x));
  const minY = Math.min(...rotated.map((point) => point.y));
  const maxY = Math.max(...rotated.map((point) => point.y));
  const boxArea = Math.max(1e-6, (maxX - minX) * (maxY - minY));
  let polygonArea = 0;
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length];
    polygonArea += points[index].x * next.y - next.x * points[index].y;
  }
  const errorRatio = Math.max(0, 1 - Math.abs(polygonArea * 0.5) / boxArea);
  return {
    simple: errorRatio <= 0.08,
    centerEastMeters: (minX + maxX) * 0.5,
    centerNorthMeters: (minY + maxY) * 0.5,
    widthMeters: maxX - minX,
    depthMeters: maxY - minY,
    headingRadians: heading,
    errorRatio
  };
}

/** Worker-safe arbitrary polygon extrusion with courtyards and stable facade coordinates. */
export function generateProceduralBuilding(
  building: SemanticBuilding,
  featureId = 0
): ProceduralBuildingVertexData {
  const footprint = normalizeBuildingFootprint(building.footprint);
  if (!footprint) throw new Error(`Building ${building.id} has no usable footprint.`);
  const dimensions = inferBuildingDimensions(building);
  const minHeight = Math.max(0, building.minHeightMeters ?? (building.minFloor ?? 0) * 3.1);
  const height = Math.max(minHeight + 1, dimensions.heightMeters);
  const positions: number[] = [];
  const normals: number[] = [];
  const facade: number[] = [];
  const featureIds: number[] = [];
  const indices: number[] = [];

  const vertex = (
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number
  ): number => {
    const index = positions.length / 3;
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
    facade.push(u, v);
    featureIds.push(featureId);
    return index;
  };

  for (const polygon of footprint.polygons) {
    const local = localize(polygon);
    const contour = local.outer.map((point) => new THREE.Vector2(point.x, point.y));
    const holes = local.holes.map((ring) =>
      ring.map((point) => new THREE.Vector2(point.x, point.y))
    );
    const roofBase = positions.length / 3;
    const roofPoints = [...local.outer, ...local.holes.flat()];
    for (const point of roofPoints) vertex(point.x, point.y, height, 0, 0, 1, point.x, point.y);
    for (const triangle of THREE.ShapeUtils.triangulateShape(contour, holes)) {
      indices.push(roofBase + triangle[0], roofBase + triangle[1], roofBase + triangle[2]);
    }

    const wallRings = [local.outer, ...local.holes];
    for (const ring of wallRings) {
      let distance = 0;
      for (let index = 0; index < ring.length; index += 1) {
        const start = ring[index];
        const end = ring[(index + 1) % ring.length];
        const length = Math.hypot(end.x - start.x, end.y - start.y);
        if (length < 0.05) continue;
        const nx = (end.y - start.y) / length;
        const ny = -(end.x - start.x) / length;
        const a = vertex(start.x, start.y, minHeight, nx, ny, 0, distance, 0);
        const b = vertex(end.x, end.y, minHeight, nx, ny, 0, distance + length, 0);
        const c = vertex(end.x, end.y, height, nx, ny, 0, distance + length, height - minHeight);
        const d = vertex(start.x, start.y, height, nx, ny, 0, distance, height - minHeight);
        indices.push(a, b, c, a, c, d);
        distance += length;
      }
    }
  }
  void resolveRoof(building); // roof descriptor is retained for the richer mesh stage.
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    facadeCoordinates: new Float32Array(facade),
    featureIds: new Float32Array(featureIds),
    indices: new Uint32Array(indices),
    heightMeters: height,
    minHeightMeters: minHeight
  };
}
