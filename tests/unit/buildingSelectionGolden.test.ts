import { describe, expect, it } from "vitest";

import {
  rankBuildingsByHeight,
  selectEligiblePrefix,
  selectTallest
} from "../../src/world/buildings/BuildingHeightRanking";
import { inferBuildingDimensions } from "../../src/world/buildings/BuildingSemantics";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingSemantics";

function building(
  id: string,
  archetype: SemanticBuilding["archetype"],
  overrides: Partial<SemanticBuilding> = {}
): SemanticBuilding {
  return {
    id,
    archetype,
    footprint: { polygons: [{ outer: [{ latitude: 51.47, longitude: -0.45 }] }] },
    ...overrides
  } as SemanticBuilding;
}

/**
 * The comparator exactly as it existed inline in the renderer admission path,
 * recomputing dimensions on both operands for every comparison. Behaviour of
 * any optimized ranking must remain identical to this reference.
 */
function referenceComparator(left: SemanticBuilding, right: SemanticBuilding): number {
  return (
    inferBuildingDimensions(right).heightMeters - inferBuildingDimensions(left).heightMeters ||
    left.id.localeCompare(right.id)
  );
}

function referenceRanking(identities: readonly SemanticBuilding[]): string[] {
  return [...identities].sort(referenceComparator).map((entry) => entry.id);
}

const AUTHORITATIVE = [
  building("auth-tall", "office", { heightMeters: 120 }),
  building("auth-mid", "residential", { heightMeters: 24 }),
  building("auth-low", "retail", { heightMeters: 6 })
];

const FLOOR_DERIVED = [
  building("floors-12", "office", { numFloors: 12 }),
  building("floors-3", "residential", { numFloors: 3 }),
  building("floors-1", "warehouse", { numFloors: 1 })
];

// No height and no floors: the deterministic id-seeded fallback path.
const FULLY_INFERRED = [
  building("inferred-a", "residential"),
  building("inferred-b", "industrial"),
  building("inferred-c", "warehouse"),
  building("inferred-d", "civic")
];

// Identical heights so ordering is decided purely by the id tie-break.
const TIED = [
  building("tie-c", "office", { heightMeters: 40 }),
  building("tie-a", "office", { heightMeters: 40 }),
  building("tie-b", "office", { heightMeters: 40 })
];

const MIXED = [...AUTHORITATIVE, ...FLOOR_DERIVED, ...FULLY_INFERRED, ...TIED];

describe("building height ranking golden selection", () => {
  it("matches the reference comparator for authoritative heights", () => {
    expect(rankBuildingsByHeight(AUTHORITATIVE).map((b) => b.id)).toEqual(
      referenceRanking(AUTHORITATIVE)
    );
  });

  it("matches the reference comparator for floor-derived heights", () => {
    expect(rankBuildingsByHeight(FLOOR_DERIVED).map((b) => b.id)).toEqual(
      referenceRanking(FLOOR_DERIVED)
    );
  });

  it("matches the reference comparator for fully inferred heights", () => {
    expect(rankBuildingsByHeight(FULLY_INFERRED).map((b) => b.id)).toEqual(
      referenceRanking(FULLY_INFERRED)
    );
  });

  it("breaks equal-height ties by identifier, ascending", () => {
    expect(rankBuildingsByHeight(TIED).map((b) => b.id)).toEqual(["tie-a", "tie-b", "tie-c"]);
    expect(rankBuildingsByHeight(TIED).map((b) => b.id)).toEqual(referenceRanking(TIED));
  });

  it("matches the reference comparator across a mixed population", () => {
    expect(rankBuildingsByHeight(MIXED).map((b) => b.id)).toEqual(referenceRanking(MIXED));
  });

  it("selects the same identifiers as the reference under cap pressure", () => {
    for (const capacity of [0, 1, 3, 7, MIXED.length, MIXED.length + 5]) {
      expect(selectTallest(MIXED, capacity).map((b) => b.id)).toEqual(
        referenceRanking(MIXED).slice(0, Math.max(0, capacity))
      );
    }
  });

  it("treats a negative remaining capacity as selecting nothing", () => {
    expect(selectTallest(MIXED, -10)).toEqual([]);
  });

  it("does not mutate the caller's identity array", () => {
    const source = [...MIXED];
    rankBuildingsByHeight(source);
    expect(source.map((b) => b.id)).toEqual(MIXED.map((b) => b.id));
  });
});

describe("structural ordered-prefix scan equivalence", () => {
  /** The original structural path: filter, then sort, then slice. */
  function referenceStructural(
    identities: readonly SemanticBuilding[],
    capacity: number,
    isEligible: (building: SemanticBuilding) => boolean
  ): string[] {
    return identities
      .filter(isEligible)
      .sort(referenceComparator)
      .slice(0, Math.max(0, capacity))
      .map((entry) => entry.id);
  }

  const ALWAYS = () => true;
  const NEVER = () => false;
  const BY_ARCHETYPE = (b: SemanticBuilding) => b.archetype === "office";
  const ALTERNATING = (() => {
    const order = new Map(MIXED.map((b, index) => [b.id, index % 2 === 0]));
    return (b: SemanticBuilding) => order.get(b.id) ?? false;
  })();

  const PREDICATES: [string, (b: SemanticBuilding) => boolean][] = [
    ["all procedural", ALWAYS],
    ["all premium/suppressed", NEVER],
    ["mixed by archetype", BY_ARCHETYPE],
    ["alternating eligibility", ALTERNATING]
  ];

  for (const [name, predicate] of PREDICATES) {
    it(`matches filter+sort+slice for ${name} across capacities`, () => {
      const ranked = rankBuildingsByHeight(MIXED);
      const eligibleCount = MIXED.filter(predicate).length;
      for (const capacity of [0, 1, 2, eligibleCount, eligibleCount + 1, MIXED.length + 10]) {
        const { selected } = selectEligiblePrefix(ranked, capacity, predicate);
        expect(selected.map((b) => b.id)).toEqual(
          referenceStructural(MIXED, capacity, predicate)
        );
      }
    });
  }

  it("does not inspect anything when capacity is zero or negative", () => {
    const ranked = rankBuildingsByHeight(MIXED);
    expect(selectEligiblePrefix(ranked, 0, ALWAYS).inspected).toBe(0);
    expect(selectEligiblePrefix(ranked, -5, ALWAYS).inspected).toBe(0);
  });

  it("stops early instead of scanning the whole ranked sequence", () => {
    const ranked = rankBuildingsByHeight(MIXED);
    const { selected, inspected } = selectEligiblePrefix(ranked, 2, ALWAYS);
    expect(selected).toHaveLength(2);
    expect(inspected).toBe(2);
    expect(inspected).toBeLessThan(ranked.length);
  });

  it("scans the full sequence when eligible entries are sparse", () => {
    const ranked = rankBuildingsByHeight(MIXED);
    const { inspected } = selectEligiblePrefix(ranked, 99, NEVER);
    expect(inspected).toBe(ranked.length);
  });

  it("does not mutate the ranked source", () => {
    const ranked = rankBuildingsByHeight(MIXED);
    const before = ranked.map((b) => b.id);
    selectEligiblePrefix(ranked, 3, ALWAYS);
    expect(ranked.map((b) => b.id)).toEqual(before);
  });
});
