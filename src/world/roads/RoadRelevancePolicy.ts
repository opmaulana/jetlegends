import type { WorldRelevanceBand } from "../relevance";
import type { RoadClass, RoadSegment } from "./RoadGraph";
import type { RoadRepresentationTier } from "./RoadVisualBatch";

export interface RoadVisualPolicy {
  readonly tier: RoadRepresentationTier;
  readonly expensive: boolean;
  readonly connectors: boolean;
  readonly shoulders: boolean;
  readonly markings: boolean;
  readonly lamps: boolean;
  readonly traffic: boolean;
  readonly corridorClasses: ReadonlySet<RoadClass>;
}

const ALL_ROADS = new Set<RoadClass>([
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
const DRIVABLE_ROADS = new Set<RoadClass>([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "residential",
  "living_street",
  "unclassified",
  "service"
]);
const STRUCTURAL_ROADS = new Set<RoadClass>([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary"
]);
const MAJOR_ROADS = new Set<RoadClass>(["motorway", "trunk", "primary"]);

const POLICIES: Readonly<Record<WorldRelevanceBand, RoadVisualPolicy>> = {
  CORE: {
    tier: "FULL_METRIC",
    expensive: true,
    connectors: true,
    shoulders: true,
    markings: true,
    lamps: true,
    traffic: true,
    corridorClasses: ALL_ROADS
  },
  NEAR_GUARD: {
    tier: "SURFACE",
    expensive: true,
    connectors: false,
    shoulders: false,
    markings: false,
    lamps: false,
    traffic: false,
    corridorClasses: DRIVABLE_ROADS
  },
  MID_GUARD: {
    tier: "CORRIDOR",
    expensive: false,
    connectors: false,
    shoulders: false,
    markings: false,
    lamps: false,
    traffic: false,
    corridorClasses: STRUCTURAL_ROADS
  },
  PREDICTIVE: {
    tier: "MAJOR_NETWORK",
    expensive: false,
    connectors: false,
    shoulders: false,
    markings: false,
    lamps: false,
    traffic: false,
    corridorClasses: MAJOR_ROADS
  },
  BACKGROUND: {
    tier: "MAJOR_NETWORK",
    expensive: false,
    connectors: false,
    shoulders: false,
    markings: false,
    lamps: false,
    traffic: false,
    corridorClasses: MAJOR_ROADS
  },
  OUTSIDE: {
    tier: "NONE",
    expensive: false,
    connectors: false,
    shoulders: false,
    markings: false,
    lamps: false,
    traffic: false,
    corridorClasses: new Set<RoadClass>()
  }
};

const HIGH_ALTITUDE_CORE: RoadVisualPolicy = {
  ...POLICIES.MID_GUARD,
  corridorClasses: STRUCTURAL_ROADS
};
const CRUISE_ALTITUDE_CORE: RoadVisualPolicy = {
  ...POLICIES.PREDICTIVE,
  corridorClasses: MAJOR_ROADS
};

export function roadVisualPolicyForBand(
  band: WorldRelevanceBand,
  altitudeMeters = 0
): RoadVisualPolicy {
  // The projected footprint grows naturally with altitude; representation
  // still has to reflect screen usefulness inside that footprint. At high
  // altitude even CORE is a structural network, and at cruise it is major
  // corridors only. This never changes semantic RoadGraph membership.
  if (band === "CORE" || band === "NEAR_GUARD") {
    if (altitudeMeters >= 7_000) return CRUISE_ALTITUDE_CORE;
    if (altitudeMeters >= 2_500) return HIGH_ALTITUDE_CORE;
  }
  return POLICIES[band];
}

/** Representation eligibility only; the authoritative segment is never changed. */
export function roadSegmentVisibleInPolicy(
  segment: Pick<RoadSegment, "roadClass" | "transportSubtype">,
  policy: RoadVisualPolicy
): boolean {
  const subtype = segment.transportSubtype;
  if (subtype !== undefined && subtype !== "road") return false;
  return policy.corridorClasses.has(segment.roadClass);
}

export type WorldRelevanceRoadArm = "legacy" | "relevance";

/** Production is relevance-driven; DEV may restore Stage 1C for matched A/B captures. */
export function readWorldRelevanceRoadArm(): WorldRelevanceRoadArm {
  if (!import.meta.env.DEV) return "relevance";
  try {
    const query =
      typeof window === "undefined"
        ? null
        : new URLSearchParams(window.location.search).get("worldRelevanceArm");
    if (query === "A" || query === "legacy") return "legacy";
    if (query === "B" || query === "relevance") return "relevance";
    const arm = globalThis.localStorage?.getItem("jla.worldRelevanceArm");
    if (arm === "A" || arm === "legacy") return "legacy";
    if (arm === "B" || arm === "relevance") return "relevance";
  } catch {
    // Storage is absent in tests and workers; production-equivalent default.
  }
  return "relevance";
}
