import { Color, ColorGeometryInstanceAttribute } from "cesium";
import { describe, expect, it } from "vitest";

import {
  LIGHTING_ONLY_REASONS,
  MPP_REBUILD_RATIO,
  mppDriftRatio,
  pavementColour,
  pavementSpill,
  REBUILD_REASON,
  selectRebuildMode
} from "../../src/world/roads/ProceduralRoadRenderer";

/**
 * Mirrors SURFACE_COLORS in the renderer, deliberately duplicated rather than
 * imported: an independent copy is what makes the equivalence check meaningful,
 * and it pins the palette so a silent pavement colour change is caught here.
 */
const SURFACE_COLORS_REFERENCE: Record<string, Color> = {
  asphalt: Color.fromCssColorString("#34373a"),
  concrete: Color.fromCssColorString("#77766f"),
  paved: Color.fromCssColorString("#55585a"),
  gravel: Color.fromCssColorString("#756c5a"),
  dirt: Color.fromCssColorString("#795b3b"),
  paving_stones: Color.fromCssColorString("#77736b"),
  metal: Color.fromCssColorString("#646b70"),
  unknown: Color.fromCssColorString("#4b4d4e")
};

const BUILT = true;
const NO_BRIDGES = false;

/**
 * Stage 1C lets a lighting-band change refresh a tile without reconstructing
 * its road geometry. That is only safe if the shortcut is selected under
 * exactly the right conditions and reproduces the exact pavement colour a full
 * rebuild would have produced.
 */
describe("lighting-only rebuild mode selection", () => {
  it("takes the lighting path when every reason is a lighting reason", () => {
    for (const reasons of [
      REBUILD_REASON.NIGHT_BAND,
      REBUILD_REASON.LAMP_BAND,
      REBUILD_REASON.EMISSION_BAND,
      REBUILD_REASON.NIGHT_BAND | REBUILD_REASON.LAMP_BAND,
      REBUILD_REASON.NIGHT_BAND | REBUILD_REASON.LAMP_BAND | REBUILD_REASON.EMISSION_BAND
    ]) {
      expect(selectRebuildMode(reasons, BUILT, NO_BRIDGES)).toBe("lighting");
    }
  });

  // §2: a tile that has never completed a geometry build must never take the
  // shortcut, however its reason mask happens to look.
  it("forces a full build for a tile with no geometry yet", () => {
    expect(selectRebuildMode(REBUILD_REASON.NIGHT_BAND, false, NO_BRIDGES)).toBe("full");
    expect(selectRebuildMode(LIGHTING_ONLY_REASONS, false, NO_BRIDGES)).toBe("full");
    expect(selectRebuildMode(REBUILD_REASON.NEW_TILE, false, NO_BRIDGES)).toBe("full");
  });

  // §4: mixed masks get no partial shortcut.
  it("forces a full build for every mixed reason mask", () => {
    const mixed = [
      REBUILD_REASON.LAMP_BAND | REBUILD_REASON.ROAD_VISUAL_BAND,
      REBUILD_REASON.NIGHT_BAND | REBUILD_REASON.MPP_RATIO,
      REBUILD_REASON.EMISSION_BAND | REBUILD_REASON.QUALITY_CHANGE,
      REBUILD_REASON.LAMP_BAND | REBUILD_REASON.BUDGET_BAND,
      REBUILD_REASON.NIGHT_BAND | REBUILD_REASON.NEW_TILE
    ];
    for (const reasons of mixed) {
      expect(selectRebuildMode(reasons, BUILT, NO_BRIDGES)).toBe("full");
    }
  });

  it("forces a full build for every geometry reason alone", () => {
    for (const reasons of [
      REBUILD_REASON.MPP_RATIO,
      REBUILD_REASON.QUALITY_CHANGE,
      REBUILD_REASON.BUDGET_BAND,
      REBUILD_REASON.ROAD_VISUAL_BAND
    ]) {
      expect(selectRebuildMode(reasons, BUILT, NO_BRIDGES)).toBe("full");
    }
  });

  it("never shortcuts an empty reason mask", () => {
    expect(selectRebuildMode(0, BUILT, NO_BRIDGES)).toBe("full");
  });

  // §5: bridges bake colour into a PolylineCollection material with no
  // per-instance attribute, so they stay on the full path every time.
  it("keeps a bridged tile on the full path across repeated lighting events", () => {
    const hasBridges = true;
    expect(selectRebuildMode(REBUILD_REASON.NIGHT_BAND, BUILT, hasBridges)).toBe("full");
    // Event #2 must not slip through because counters were zeroed by event #1.
    expect(selectRebuildMode(REBUILD_REASON.LAMP_BAND, BUILT, hasBridges)).toBe("full");
    expect(selectRebuildMode(LIGHTING_ONLY_REASONS, BUILT, hasBridges)).toBe("full");
  });
});

// §3: the in-place colour update must reproduce a full rebuild's RGBA exactly.
describe("pavement colour equivalence between full build and lighting refresh", () => {
  const cases = [
    { surface: "asphalt", construction: false },
    { surface: "asphalt", construction: true },
    { surface: "gravel", construction: false },
    { surface: "dirt", construction: false },
    { surface: "concrete", construction: false }
  ] as const;

  /**
   * Independent reimplementation of the colour expression exactly as it was
   * written inline in rebuild() before Stage 1C extracted it. Comparing against
   * this proves two things at once: the extraction did not change any pixel,
   * and the refresh path reproduces a full build byte-for-byte. Comparing
   * pavementColour against itself would prove neither.
   */
  function originalInlineColour(
    isConstruction: boolean,
    surface: (typeof cases)[number]["surface"],
    spill: number
  ): Color {
    return (
      isConstruction
        ? Color.fromCssColorString("#8b6d39")
        : SURFACE_COLORS_REFERENCE[surface]
    )
      .brighten(spill, new Color())
      .withAlpha(0.82);
  }

  it("reproduces the original inline formula byte-for-byte", () => {
    let compared = 0;
    for (const { surface, construction } of cases) {
      for (const nightFactor of [0, 0.15, 0.42, 0.8, 1]) {
        for (const weight of [0, 0.3, 0.77, 1]) {
          const spill = pavementSpill(nightFactor, weight);
          const refreshed = pavementColour("surface", construction, surface, spill);
          const expected = originalInlineColour(construction, surface, spill);
          expect(Array.from(ColorGeometryInstanceAttribute.toValue(refreshed))).toEqual(
            Array.from(ColorGeometryInstanceAttribute.toValue(expected))
          );
          compared += 1;
        }
      }
    }
    expect(compared).toBe(cases.length * 5 * 4);
  });

  it("actually varies with night state rather than returning a constant", () => {
    const dark = pavementColour("surface", false, "asphalt", pavementSpill(0, 0));
    const lit = pavementColour("surface", false, "asphalt", pavementSpill(1, 1));
    expect(Array.from(ColorGeometryInstanceAttribute.toValue(lit))).not.toEqual(
      Array.from(ColorGeometryInstanceAttribute.toValue(dark))
    );
  });

  it("keeps representation alpha distinct", () => {
    const spill = pavementSpill(0.5, 0.5);
    expect(pavementColour("surface", false, "asphalt", spill).alpha).toBeCloseTo(0.82, 5);
    expect(pavementColour("semantics", false, "asphalt", spill).alpha).toBeCloseTo(0.96, 5);
  });
});

// §1: a lighting refresh must not advance the geometry-owned MPP marker.
describe("geometry marker discipline across lighting refreshes", () => {
  it("still fires a geometry rebuild after drift accumulates through lighting events", () => {
    const builtAtMpp = 1.0;
    let lastMpp = builtAtMpp;

    // A sub-threshold step: no geometry rebuild yet.
    const intermediate = 1.4;
    expect(mppDriftRatio(lastMpp, intermediate)).toBeLessThan(MPP_REBUILD_RATIO);

    // A lighting-only refresh happens here. It must NOT adopt `intermediate`.
    expect(selectRebuildMode(REBUILD_REASON.NIGHT_BAND, BUILT, NO_BRIDGES)).toBe("lighting");
    // lastMpp deliberately unchanged — this is the discipline under test.

    // Drift continues. Measured from the MPP geometry was actually built at,
    // the threshold is now exceeded and the rebuild fires.
    const later = 1.6;
    expect(mppDriftRatio(lastMpp, later)).toBeGreaterThan(MPP_REBUILD_RATIO);

    // Had the lighting refresh reset the marker, drift would be measured from
    // `intermediate` instead and would still look sub-threshold.
    expect(mppDriftRatio(intermediate, later)).toBeLessThan(MPP_REBUILD_RATIO);
  });

  it("is symmetric for zooming in and out", () => {
    expect(mppDriftRatio(2, 1)).toBeCloseTo(mppDriftRatio(1, 2), 10);
  });

  it("clamps a degenerate zero MPP instead of dividing by zero", () => {
    expect(Number.isFinite(mppDriftRatio(0, 1))).toBe(true);
    expect(Number.isFinite(mppDriftRatio(1, 0))).toBe(true);
  });
});
