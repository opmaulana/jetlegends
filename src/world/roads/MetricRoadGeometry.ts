export interface MetricRoadPoint {
  xMeters: number;
  yMeters: number;
}

export interface MetricRoadVertex extends MetricRoadPoint {
  /** Index of the unchanged source-centerline point this edge vertex belongs to. */
  centerlineIndex: number;
  side: -1 | 1;
}

export interface MetricRoadRibbon {
  vertices: readonly MetricRoadVertex[];
  indices: readonly number[];
  joinKinds: readonly ("endpoint" | "miter" | "bevel")[];
}

export const DEFAULT_ROAD_MITER_LIMIT = 2.5;

function unit(x: number, y: number): { x: number; y: number } | undefined {
  const length = Math.hypot(x, y);
  if (length < 1e-6) return undefined;
  return { x: x / length, y: y / length };
}

function segmentRight(
  points: readonly MetricRoadPoint[],
  from: number,
  to: number
): { x: number; y: number } | undefined {
  const tangent = unit(
    points[to].xMeters - points[from].xMeters,
    points[to].yMeters - points[from].yMeters
  );
  return tangent ? { x: tangent.y, y: -tangent.x } : undefined;
}

/**
 * Builds a constant-metre-width triangle strip around an unchanged centerline.
 *
 * Sharp turns use two bounded cross-sections at the source vertex. That is a
 * bevel join: it adds geometry at the corner without moving, smoothing, or
 * inventing a replacement centerline. Every returned edge pair averages back
 * to its authoritative input point.
 */
export function buildMetricRoadRibbon(
  centerline: readonly MetricRoadPoint[],
  widthMeters: number,
  miterLimit = DEFAULT_ROAD_MITER_LIMIT
): MetricRoadRibbon {
  if (centerline.length < 2 || !Number.isFinite(widthMeters) || widthMeters <= 0) {
    return { vertices: [], indices: [], joinKinds: [] };
  }
  const halfWidth = widthMeters * 0.5;
  const sections: Array<{
    centerlineIndex: number;
    rightX: number;
    rightY: number;
    kind: "endpoint" | "miter" | "bevel";
  }> = [];
  const append = (
    centerlineIndex: number,
    rightX: number,
    rightY: number,
    kind: "endpoint" | "miter" | "bevel"
  ) => sections.push({ centerlineIndex, rightX, rightY, kind });

  for (let index = 0; index < centerline.length; index += 1) {
    const previous = index > 0 ? segmentRight(centerline, index - 1, index) : undefined;
    const next =
      index + 1 < centerline.length ? segmentRight(centerline, index, index + 1) : undefined;
    if (!previous && !next) continue;
    if (!previous || !next) {
      const normal = previous ?? next!;
      append(index, normal.x * halfWidth, normal.y * halfWidth, "endpoint");
      continue;
    }

    const miter = unit(previous.x + next.x, previous.y + next.y);
    const denominator = miter ? miter.x * next.x + miter.y * next.y : 0;
    const scale = Math.abs(denominator) > 1e-5 ? halfWidth / denominator : Number.POSITIVE_INFINITY;
    if (miter && scale > 0 && scale <= halfWidth * Math.max(1, miterLimit)) {
      append(index, miter.x * scale, miter.y * scale, "miter");
    } else {
      append(index, previous.x * halfWidth, previous.y * halfWidth, "bevel");
      append(index, next.x * halfWidth, next.y * halfWidth, "bevel");
    }
  }

  const vertices: MetricRoadVertex[] = [];
  for (const section of sections) {
    const center = centerline[section.centerlineIndex];
    vertices.push({
      xMeters: center.xMeters - section.rightX,
      yMeters: center.yMeters - section.rightY,
      centerlineIndex: section.centerlineIndex,
      side: -1
    });
    vertices.push({
      xMeters: center.xMeters + section.rightX,
      yMeters: center.yMeters + section.rightY,
      centerlineIndex: section.centerlineIndex,
      side: 1
    });
  }

  const indices: number[] = [];
  for (let section = 1; section < sections.length; section += 1) {
    const previous = (section - 1) * 2;
    const current = section * 2;
    indices.push(previous, previous + 1, current, previous + 1, current + 1, current);
  }
  return { vertices, indices, joinKinds: sections.map((section) => section.kind) };
}

/** The physical width recovered from a left/right edge pair. */
export function metricRoadSectionWidth(ribbon: MetricRoadRibbon, sectionIndex: number): number {
  const left = ribbon.vertices[sectionIndex * 2];
  const right = ribbon.vertices[sectionIndex * 2 + 1];
  return left && right ? Math.hypot(right.xMeters - left.xMeters, right.yMeters - left.yMeters) : 0;
}

/** The source center recovered from a physical edge pair. */
export function metricRoadSectionCenter(
  ribbon: MetricRoadRibbon,
  sectionIndex: number
): MetricRoadPoint | undefined {
  const left = ribbon.vertices[sectionIndex * 2];
  const right = ribbon.vertices[sectionIndex * 2 + 1];
  return left && right
    ? {
        xMeters: (left.xMeters + right.xMeters) * 0.5,
        yMeters: (left.yMeters + right.yMeters) * 0.5
      }
    : undefined;
}
