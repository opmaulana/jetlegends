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
  roofShape: ReturnType<typeof resolveRoof>["shape"];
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

function localize(
  polygon: BuildingPolygon,
  referenceOrigin = polygon.outer[0]
): { outer: LocalPoint[]; holes: LocalPoint[][] } {
  const origin = referenceOrigin;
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
  featureId = 0,
  referenceOrigin?: { longitude: number; latitude: number }
): ProceduralBuildingVertexData {
  const footprint = normalizeBuildingFootprint(building.footprint);
  if (!footprint) throw new Error(`Building ${building.id} has no usable footprint.`);
  const dimensions = inferBuildingDimensions(building);
  const minHeight = Math.max(0, building.minHeightMeters ?? (building.minFloor ?? 0) * 3.1);
  const height = Math.max(minHeight + 1, dimensions.heightMeters);
  const roof = resolveRoof(building);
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

  const localPolygons = footprint.polygons.map((polygon) =>
    localize(polygon, referenceOrigin ?? footprint.polygons[0].outer[0])
  );
  const footprintPoints = localPolygons.flatMap((polygon) => polygon.outer);
  const minX = Math.min(...footprintPoints.map((point) => point.x));
  const maxX = Math.max(...footprintPoints.map((point) => point.x));
  const minY = Math.min(...footprintPoints.map((point) => point.y));
  const maxY = Math.max(...footprintPoints.map((point) => point.y));
  const width = Math.max(1, maxX - minX);
  const depth = Math.max(1, maxY - minY);
  const roofHeight =
    roof.shape === "flat"
      ? 0
      : Math.min(
          Math.max(0.8, height - minHeight - 1),
          roof.heightMeters ?? Math.max(1.2, Math.min(6, Math.min(width, depth) * 0.28))
        );
  const eaveHeight = height - roofHeight;
  const direction =
    roof.directionDegrees === undefined
      ? width >= depth
        ? 0
        : Math.PI * 0.5
      : (roof.directionDegrees * Math.PI) / 180;
  const alongX = Math.cos(direction);
  const alongY = Math.sin(direction);
  const acrossX = -alongY;
  const acrossY = alongX;
  const project = (point: LocalPoint, x: number, y: number): number => point.x * x + point.y * y;
  const along = footprintPoints.map((point) => project(point, alongX, alongY));
  const across = footprintPoints.map((point) => project(point, acrossX, acrossY));
  const alongMin = Math.min(...along);
  const alongSpan = Math.max(1e-6, Math.max(...along) - alongMin);
  const acrossMin = Math.min(...across);
  const acrossSpan = Math.max(1e-6, Math.max(...across) - acrossMin);
  const roofFactor = (point: LocalPoint): number => {
    const u = Math.max(0, Math.min(1, (project(point, alongX, alongY) - alongMin) / alongSpan));
    const v = Math.max(0, Math.min(1, (project(point, acrossX, acrossY) - acrossMin) / acrossSpan));
    if (roof.shape === "skillion") return u;
    if (roof.shape === "gabled") return 1 - Math.abs(v * 2 - 1);
    if (roof.shape === "pyramidal") {
      return Math.max(0, 1 - Math.max(Math.abs(u * 2 - 1), Math.abs(v * 2 - 1)));
    }
    if (roof.shape === "hipped") {
      const aspect = Math.max(1, alongSpan / acrossSpan);
      return Math.max(0, Math.min(1 - Math.abs(v * 2 - 1), (1 - Math.abs(u * 2 - 1)) * aspect));
    }
    return 0;
  };

  const midpoint = (left: LocalPoint, right: LocalPoint): LocalPoint => ({
    x: (left.x + right.x) * 0.5,
    y: (left.y + right.y) * 0.5
  });
  const subdivide = (triangles: LocalPoint[][]): LocalPoint[][] =>
    triangles.flatMap(([a, b, c]) => {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      return [
        [a, ab, ca],
        [ab, b, bc],
        [ca, bc, c],
        [ab, bc, ca]
      ];
    });

  for (const local of localPolygons) {
    const contour = local.outer.map((point) => new THREE.Vector2(point.x, point.y));
    const holes = local.holes.map((ring) =>
      ring.map((point) => new THREE.Vector2(point.x, point.y))
    );
    const roofPoints = [...local.outer, ...local.holes.flat()];
    let roofTriangles = THREE.ShapeUtils.triangulateShape(contour, holes).map((triangle) =>
      triangle.map((index) => roofPoints[index])
    );
    if (roofHeight > 0) roofTriangles = subdivide(subdivide(roofTriangles));
    for (const [a, b, c] of roofTriangles) {
      const az = eaveHeight + roofHeight * roofFactor(a);
      const bz = eaveHeight + roofHeight * roofFactor(b);
      const cz = eaveHeight + roofHeight * roofFactor(c);
      const ab = { x: b.x - a.x, y: b.y - a.y, z: bz - az };
      const ac = { x: c.x - a.x, y: c.y - a.y, z: cz - az };
      const nx = ab.y * ac.z - ab.z * ac.y;
      const ny = ab.z * ac.x - ab.x * ac.z;
      const nz = ab.x * ac.y - ab.y * ac.x;
      const normalLength = Math.max(1e-9, Math.hypot(nx, ny, nz));
      const roofNormal = {
        x: nx / normalLength,
        y: ny / normalLength,
        z: Math.abs(nz / normalLength)
      };
      const ia = vertex(a.x, a.y, az, roofNormal.x, roofNormal.y, roofNormal.z, a.x, a.y);
      const ib = vertex(b.x, b.y, bz, roofNormal.x, roofNormal.y, roofNormal.z, b.x, b.y);
      const ic = vertex(c.x, c.y, cz, roofNormal.x, roofNormal.y, roofNormal.z, c.x, c.y);
      indices.push(ia, ib, ic);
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
        const c = vertex(
          end.x,
          end.y,
          eaveHeight,
          nx,
          ny,
          0,
          distance + length,
          eaveHeight - minHeight
        );
        const d = vertex(start.x, start.y, eaveHeight, nx, ny, 0, distance, eaveHeight - minHeight);
        indices.push(a, b, c, a, c, d);
        distance += length;
      }
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    facadeCoordinates: new Float32Array(facade),
    featureIds: new Float32Array(featureIds),
    indices: new Uint32Array(indices),
    heightMeters: height,
    minHeightMeters: minHeight,
    roofShape: roof.shape
  };
}
