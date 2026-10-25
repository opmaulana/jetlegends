/**
 * Software rasteriser for Cesium ground-polyline classification volumes.
 *
 * What it reproduces (Cesium 1.129, verified in source):
 *   - GroundPolylineGeometry extrudes every vertex pair into a wall from
 *     ApproximateTerrainHeights' min to max for the segment's rectangle
 *     (Core/GroundPolylineGeometry.js, adjustHeights).
 *   - PolylineShadowVolumeVS pushes the wall out by `width` pixels and depth-
 *     clamps it, so the whole in-front silhouette rasterises.
 *   - The render state has no depth test, no depth write and pre-multiplied
 *     blending (Scene/GroundPolylinePrimitive.js getRenderState). Every covered
 *     pixel runs the fragment shader; nothing is rejected early by depth.
 *   - Each batch queues a terrain command and a derived 3D-Tiles command, so
 *     the silhouette is rasterised twice when a tileset is in the scene.
 *
 * The output is fragment counts, which are exact for the geometry given. The
 * millisecond figures derived from them elsewhere are an explicit assumption.
 */

export interface Camera {
  altitudeMeters: number;
  /** Clockwise from north, degrees. */
  headingDegrees: number;
  /** Negative looks down, degrees. */
  pitchDegrees: number;
  verticalFovDegrees: number;
  aspect: number;
}

export interface Wall {
  a: { east: number; north: number };
  b: { east: number; north: number };
  bottom: number;
  top: number;
  /** Screen-space line width in device pixels (GroundPolylineGeometry.width). */
  widthPx: number;
}

export interface CoverageResult {
  walls: number;
  /** Fragments per full-screen pixel, averaged over the screen. */
  meanOverdraw: number;
  p50Overdraw: number;
  p95Overdraw: number;
  maxOverdraw: number;
  /** Fraction of the screen touched by at least one volume. */
  coveredFraction: number;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function cameraBasis(camera: Camera) {
  const h = (camera.headingDegrees * Math.PI) / 180;
  const p = (camera.pitchDegrees * Math.PI) / 180;
  const forward = { x: Math.sin(h) * Math.cos(p), y: Math.cos(h) * Math.cos(p), z: Math.sin(p) };
  const right = { x: Math.cos(h), y: -Math.sin(h), z: 0 };
  const up = {
    x: right.y * forward.z - right.z * forward.y,
    y: right.z * forward.x - right.x * forward.z,
    z: right.x * forward.y - right.y * forward.x
  };
  return { forward, right, up };
}

const NEAR = 0.5;

/** Clip a camera-space polygon against z >= NEAR (Sutherland–Hodgman). */
function clipNear(points: Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    const currentIn = current.z >= NEAR;
    const nextIn = next.z >= NEAR;
    if (currentIn) out.push(current);
    if (currentIn !== nextIn) {
      const t = (NEAR - current.z) / (next.z - current.z);
      out.push({
        x: current.x + (next.x - current.x) * t,
        y: current.y + (next.y - current.y) * t,
        z: NEAR
      });
    }
  }
  return out;
}

function convexHull(points: { x: number; y: number }[]): { x: number; y: number }[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (sorted.length < 3) return sorted;
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: { x: number; y: number }[] = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: { x: number; y: number }[] = [];
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const point = sorted[index];
    while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Accumulate the per-pixel fragment count of every wall's silhouette on a
 * `gridWidth` x `gridHeight` sample grid standing in for a `deviceHeight` tall
 * framebuffer (the line width is rescaled to grid pixels).
 */
export function rasterizeWalls(
  walls: readonly Wall[],
  camera: Camera,
  gridWidth: number,
  gridHeight: number,
  deviceHeight: number
): CoverageResult {
  const counts = new Uint32Array(gridWidth * gridHeight);
  const { forward, right, up } = cameraBasis(camera);
  const focal = gridHeight / 2 / Math.tan(((camera.verticalFovDegrees * Math.PI) / 180) / 2);
  const toCamera = (east: number, north: number, height: number): Vec3 => {
    const dx = east;
    const dy = north;
    const dz = height - camera.altitudeMeters;
    return {
      x: dx * right.x + dy * right.y + dz * right.z,
      y: dx * up.x + dy * up.y + dz * up.z,
      z: dx * forward.x + dy * forward.y + dz * forward.z
    };
  };
  const project = (point: Vec3) => ({
    x: gridWidth / 2 + (point.x / point.z) * focal,
    y: gridHeight / 2 - (point.y / point.z) * focal
  });
  const pixelScale = gridHeight / deviceHeight;

  for (const wall of walls) {
    const quad = [
      toCamera(wall.a.east, wall.a.north, wall.bottom),
      toCamera(wall.b.east, wall.b.north, wall.bottom),
      toCamera(wall.b.east, wall.b.north, wall.top),
      toCamera(wall.a.east, wall.a.north, wall.top)
    ];
    const clipped = clipNear(quad);
    if (clipped.length < 3) continue;
    const projected = clipped.map(project);
    // Screen-space push along the wall normal: the projected road direction's
    // perpendicular, by half the line width each side.
    const sa = project(clipped[0]);
    const sb = project(clipped[1] ?? clipped[0]);
    let nx = -(sb.y - sa.y);
    let ny = sb.x - sa.x;
    const length = Math.hypot(nx, ny) || 1;
    nx /= length;
    ny /= length;
    const half = Math.max(0.5, (wall.widthPx * pixelScale) / 2);
    const expanded: { x: number; y: number }[] = [];
    for (const point of projected) {
      expanded.push({ x: point.x + nx * half, y: point.y + ny * half });
      expanded.push({ x: point.x - nx * half, y: point.y - ny * half });
    }
    const hull = convexHull(expanded);
    if (hull.length < 3) continue;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const point of hull) {
      minY = Math.min(minY, point.y);
      maxY = Math.max(maxY, point.y);
    }
    const rowStart = Math.max(0, Math.ceil(minY - 0.5));
    const rowEnd = Math.min(gridHeight - 1, Math.floor(maxY - 0.5));
    for (let row = rowStart; row <= rowEnd; row += 1) {
      const y = row + 0.5;
      let left = Infinity;
      let rightX = -Infinity;
      for (let index = 0; index < hull.length; index += 1) {
        const p0 = hull[index];
        const p1 = hull[(index + 1) % hull.length];
        if ((p0.y <= y && p1.y > y) || (p1.y <= y && p0.y > y)) {
          const x = p0.x + ((y - p0.y) / (p1.y - p0.y)) * (p1.x - p0.x);
          left = Math.min(left, x);
          rightX = Math.max(rightX, x);
        }
      }
      if (!(rightX > left)) continue;
      const columnStart = Math.max(0, Math.ceil(left - 0.5));
      const columnEnd = Math.min(gridWidth - 1, Math.floor(rightX - 0.5));
      const base = row * gridWidth;
      for (let column = columnStart; column <= columnEnd; column += 1) counts[base + column] += 1;
    }
  }

  const sorted = Array.from(counts).sort((a, b) => a - b);
  let sum = 0;
  let covered = 0;
  for (const value of sorted) {
    sum += value;
    if (value > 0) covered += 1;
  }
  const at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
  return {
    walls: walls.length,
    meanOverdraw: sum / sorted.length,
    p50Overdraw: at(0.5),
    p95Overdraw: at(0.95),
    maxOverdraw: sorted.at(-1) ?? 0,
    coveredFraction: covered / sorted.length
  };
}
