import type { RoadClass, RoadFlag, RoadSegment, RoadSurface } from "./RoadGraph";

const CLASS_WIDTHS: Record<RoadClass, number> = {
  motorway: 12,
  trunk: 10.5,
  primary: 9,
  secondary: 8,
  tertiary: 7,
  residential: 6,
  living_street: 5.5,
  unclassified: 5.5,
  service: 4.5,
  pedestrian: 3.5,
  footway: 1.8,
  steps: 1.6,
  path: 1.6,
  track: 3.2,
  cycleway: 2.2,
  bridleway: 2.2,
  unknown: 4.5
};

export function normalizeRoadClass(value: unknown): RoadClass {
  const normalized = String(value ?? "unknown")
    .toLowerCase()
    .replaceAll("-", "_");
  return normalized in CLASS_WIDTHS ? (normalized as RoadClass) : "unknown";
}

export function normalizeRoadSurface(value: unknown): RoadSurface {
  const normalized = String(value ?? "unknown")
    .toLowerCase()
    .replaceAll(" ", "_");
  if (normalized.includes("asphalt")) return "asphalt";
  if (normalized.includes("concrete")) return "concrete";
  if (normalized === "paved") return "paved";
  if (normalized.includes("gravel")) return "gravel";
  if (normalized === "dirt" || normalized === "earth" || normalized === "ground") return "dirt";
  if (normalized.includes("paving_stone")) return "paving_stones";
  if (normalized === "metal") return "metal";
  return "unknown";
}

export function resolveRoadWidth(segment: RoadSegment, at = 0.5): number {
  const explicit = segment.widthRules?.find((rule) => {
    const [start, end] = rule.between ?? [0, 1];
    return at >= start && at <= end;
  });
  return explicit?.value ?? CLASS_WIDTHS[segment.roadClass] ?? CLASS_WIDTHS.unknown;
}

export function activeRoadFlags(segment: RoadSegment, at = 0.5): ReadonlySet<RoadFlag> {
  const flags = new Set<RoadFlag>();
  for (const rule of segment.flagRules ?? []) {
    const [start, end] = rule.between ?? [0, 1];
    if (at >= start && at <= end) rule.value.forEach((flag) => flags.add(flag));
  }
  return flags;
}

export function roadSurfaceAt(segment: RoadSegment, at = 0.5): RoadSurface {
  return normalizeRoadSurface(
    segment.surfaceRules?.find((rule) => {
      const [start, end] = rule.between ?? [0, 1];
      return at >= start && at <= end;
    })?.value ?? (segment.roadClass === "track" ? "dirt" : "asphalt")
  );
}

/**
 * Rail and ferry identities stay in the RoadGraph (topology, routing,
 * semantics) but are never drawn or lit as pavement. Regional packs carry no
 * subtype, and everything in them is road.
 */
export function isPavedTransport(segment: Pick<RoadSegment, "transportSubtype">): boolean {
  const subtype = segment.transportSubtype;
  return subtype === undefined || subtype === "road";
}
