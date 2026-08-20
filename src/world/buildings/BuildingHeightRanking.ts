import { inferBuildingDimensions } from "./BuildingSemantics";
import type { SemanticBuilding } from "./BuildingSemantics";

/**
 * Tallest-first ordering with a deterministic identifier tie-break.
 *
 * Extracted verbatim from the renderer's admission path so the selection it
 * produces can be frozen by test before the hot path is optimized. The
 * comparator contract is exactly: descending inferred height, then ascending
 * id via `localeCompare`.
 *
 * `inferBuildingDimensions` is pure and invariant per building, so height is
 * resolved once per identity here rather than twice per comparison as the
 * original inline comparator did. That removes the allocation amplification
 * without altering the resulting order.
 */
export function rankBuildingsByHeight(
  identities: readonly SemanticBuilding[]
): SemanticBuilding[] {
  const heights = new Map<SemanticBuilding, number>();
  for (const building of identities) {
    heights.set(building, inferBuildingDimensions(building).heightMeters);
  }
  return [...identities].sort(
    (left, right) =>
      (heights.get(right) ?? 0) - (heights.get(left) ?? 0) || left.id.localeCompare(right.id)
  );
}

/** Tallest-first selection bounded by a remaining global capacity. */
export function selectTallest(
  identities: readonly SemanticBuilding[],
  capacity: number
): SemanticBuilding[] {
  return rankBuildingsByHeight(identities).slice(0, Math.max(0, capacity));
}

/**
 * Tallest-first procedural selection without a second sort.
 *
 * `ranked` is already in the total order the structural selection used, so
 * walking it and collecting eligible entries until the cap is reached yields
 * exactly what `filter(eligible).sort(rank).slice(0, capacity)` produced —
 * while evaluating eligibility only over the consumed prefix.
 *
 * Eligibility is evaluated live rather than cached: premium coverage has no
 * revision to key a cache on, so a stale eligibility result could outlive the
 * OSM refinement that changed it.
 */
export function selectEligiblePrefix(
  ranked: readonly SemanticBuilding[],
  capacity: number,
  isEligible: (building: SemanticBuilding) => boolean
): { selected: SemanticBuilding[]; inspected: number } {
  const limit = Math.max(0, capacity);
  if (limit === 0) return { selected: [], inspected: 0 };
  const selected: SemanticBuilding[] = [];
  let inspected = 0;
  for (const building of ranked) {
    inspected += 1;
    if (isEligible(building)) {
      selected.push(building);
      if (selected.length === limit) break;
    }
  }
  return { selected, inspected };
}
