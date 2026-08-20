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
