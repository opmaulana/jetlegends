/**
 * Which OpenStreetMap identities the premium 3D tileset currently draws.
 *
 * The tileset lives on the render thread; the building world that decides
 * premium versus procedural does not. The owner of the tileset therefore
 * reduces its tile events to presence deltas — an id appears when its first
 * tile loads and disappears with its last — and this set mirrors them, so
 * the decision needs no Cesium objects at all.
 */
import type { SemanticBuilding } from "./BuildingGraph";

/** Canonical `w123` / `n4` / `r56` form, or undefined for anything else. */
export function normalizedOsmId(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const text = String(value)
    .trim()
    .toLowerCase()
    .replace(/^(?:openstreetmap|osm)[:/]/, "");
  const overture = text.match(/^([nwr])(\d+)(?:@\d+)?$/);
  if (overture) return `${overture[1]}${overture[2]}`;
  const slash = text.match(/^(node|way|relation)[/:](\d+)(?:@\d+)?$/);
  if (slash) return `${slash[1][0]}${slash[2]}`;
  return undefined;
}

export interface OsmCoverageDelta {
  added: readonly string[];
  removed: readonly string[];
}

/** Whether any of a building's OpenStreetMap sources is in `present`. */
export function buildingMatchesOsm(
  building: SemanticBuilding,
  present: { has(id: string): boolean }
): boolean {
  return building.sources.some((source) => {
    if (!source.dataset.toLowerCase().includes("openstreetmap")) return false;
    const id = normalizedOsmId(source.recordId);
    return id ? present.has(id) : false;
  });
}

export class OsmCoverageSet {
  private readonly present = new Set<string>();
  /** Bumped on every change that can alter a match. */
  revision = 0;

  apply(delta: OsmCoverageDelta): void {
    let changed = false;
    for (const id of delta.added) {
      if (!this.present.has(id)) {
        this.present.add(id);
        changed = true;
      }
    }
    for (const id of delta.removed) changed = this.present.delete(id) || changed;
    if (changed) this.revision += 1;
  }

  matches(building: SemanticBuilding): boolean {
    return buildingMatchesOsm(building, this.present);
  }

  get size(): number {
    return this.present.size;
  }

  clear(): void {
    if (this.present.size === 0) return;
    this.present.clear();
    this.revision += 1;
  }
}
