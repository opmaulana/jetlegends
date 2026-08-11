import type { SemanticBuilding } from "./BuildingGraph";

export type BuildingRepresentation = "premium" | "procedural" | "suppressed";

export interface BuildingRepresentationContext {
  osmTilesetHealthy: boolean;
  proceduralEnabled: boolean;
  /** A loaded premium feature has the same stable OSM identity. */
  premiumMatched?: boolean;
  /** Conservative activation-time spatial matching confirmed equivalent geometry. */
  premiumSpatialMatch?: boolean;
}

export function hasOpenStreetMapProvenance(building: SemanticBuilding): boolean {
  return building.sources.some(
    (source) =>
      source.dataset.toLowerCase().includes("openstreetmap") ||
      source.dataset.toLowerCase() === "osm"
  );
}

/** Never suppress a real footprint merely because the global tileset is healthy. */
export function representationForBuilding(
  building: SemanticBuilding,
  context: BuildingRepresentationContext
): BuildingRepresentation {
  if (
    context.osmTilesetHealthy &&
    hasOpenStreetMapProvenance(building) &&
    (context.premiumMatched || context.premiumSpatialMatch)
  ) {
    return "premium";
  }
  if (context.proceduralEnabled) return "procedural";
  return "suppressed";
}

export type BuildingRepresentationState =
  | "procedural"
  | "premium-pending"
  | "premium"
  | "procedural-recovery";

interface RepresentationEntry {
  state: BuildingRepresentationState;
  sinceMs: number;
  premiumMatched: boolean;
}

/**
 * Stable per-feature handoff between procedural fill and loaded premium data.
 *
 * Premium coverage must remain present before it can suppress the already
 * visible procedural mesh. If a premium tile unloads, procedural recovery is
 * immediate and premium must survive a cooldown plus the normal admission
 * delay before it can take ownership again. That asymmetric hysteresis avoids
 * both holes and rapid premium/procedural blinking at a 3D Tiles LOD boundary.
 */
export class BuildingRepresentationResolver {
  private readonly entries = new Map<string, RepresentationEntry>();

  constructor(
    private readonly premiumAdmissionMs = 750,
    private readonly recoveryCooldownMs = 1_200
  ) {}

  resolve(buildingId: string, premiumMatched: boolean, nowMs: number): BuildingRepresentation {
    let entry = this.entries.get(buildingId);
    if (!entry) {
      entry = {
        state: premiumMatched ? "premium-pending" : "procedural",
        sinceMs: nowMs,
        premiumMatched
      };
      this.entries.set(buildingId, entry);
    }

    switch (entry.state) {
      case "procedural":
        if (premiumMatched) {
          entry.state = "premium-pending";
          entry.sinceMs = nowMs;
          entry.premiumMatched = true;
        }
        return "procedural";
      case "premium-pending":
        if (!premiumMatched) {
          entry.state = "procedural";
          entry.sinceMs = nowMs;
          entry.premiumMatched = false;
          return "procedural";
        }
        if (nowMs - entry.sinceMs >= this.premiumAdmissionMs) {
          entry.state = "premium";
          entry.sinceMs = nowMs;
          return "premium";
        }
        return "procedural";
      case "premium":
        if (!premiumMatched) {
          entry.state = "procedural-recovery";
          entry.sinceMs = nowMs;
          entry.premiumMatched = false;
          return "procedural";
        }
        return "premium";
      case "procedural-recovery":
        if (!premiumMatched) {
          entry.premiumMatched = false;
          return "procedural";
        }
        entry.premiumMatched = true;
        if (nowMs - entry.sinceMs >= this.recoveryCooldownMs) {
          entry.state = "premium-pending";
          entry.sinceMs = nowMs;
        }
        return "procedural";
    }
  }

  get hasPendingTransitions(): boolean {
    for (const entry of this.entries.values()) {
      if (
        entry.state === "premium-pending" ||
        (entry.state === "procedural-recovery" && entry.premiumMatched)
      ) {
        return true;
      }
    }
    return false;
  }

  stateFor(buildingId: string): BuildingRepresentationState | undefined {
    return this.entries.get(buildingId)?.state;
  }

  get counts(): Record<BuildingRepresentationState, number> {
    const counts: Record<BuildingRepresentationState, number> = {
      procedural: 0,
      "premium-pending": 0,
      premium: 0,
      "procedural-recovery": 0
    };
    for (const entry of this.entries.values()) counts[entry.state] += 1;
    return counts;
  }

  forget(buildingId: string): void {
    this.entries.delete(buildingId);
  }

  clear(): void {
    this.entries.clear();
  }
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function bounds(building: SemanticBuilding): Bounds {
  const points = building.footprint.polygons.flatMap((polygon) => polygon.outer);
  return {
    minX: Math.min(...points.map((point) => point.longitude)),
    minY: Math.min(...points.map((point) => point.latitude)),
    maxX: Math.max(...points.map((point) => point.longitude)),
    maxY: Math.max(...points.map((point) => point.latitude))
  };
}

/** Activation-time fallback for records whose provenance cannot establish identity. */
export function approximateBuildingOverlap(
  left: SemanticBuilding,
  right: SemanticBuilding
): number {
  const a = bounds(left);
  const b = bounds(right);
  const overlap =
    Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX)) *
    Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY));
  const areaA = Math.max(1e-15, (a.maxX - a.minX) * (a.maxY - a.minY));
  const areaB = Math.max(1e-15, (b.maxX - b.minX) * (b.maxY - b.minY));
  return overlap / Math.min(areaA, areaB);
}
