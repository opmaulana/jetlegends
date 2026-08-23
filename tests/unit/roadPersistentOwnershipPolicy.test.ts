import { describe, expect, it } from "vitest";

import {
  LIGHTING_ONLY_REASONS,
  REBUILD_REASON,
  selectRebuildMode
} from "../../src/world/roads/ProceduralRoadRenderer";
import {
  canReuseRoadRepresentationTier,
  readRoadBatchingArm,
  roadVisualBatchKey,
  type RetainedRoadTierState
} from "../../src/world/roads/RoadVisualBatch";

/**
 * V6 promoted persistent road ownership from a DEV arm to production policy.
 *
 * The capture that motivated it attributed rebuild triggers in a dense-London
 * night run: ROAD_VISUAL_BAND 29,810 against NEW_TILE 0 and MPP_RATIO 0. The
 * band crossing rebuilt geometry that was semantically unchanged, so the fix
 * is retained ownership across the transition rather than a cheaper rebuild.
 */
describe("V6 persistent road ownership policy", () => {
  it("defaults to persistent ownership when no arm is selected", () => {
    // Storage is absent under vitest, which is exactly the production path:
    // the default must not fall back to the rebuild-every-band WR1 lifetime.
    expect(readRoadBatchingArm()).toBe("persistent");
  });

  it("excludes the visual band from the lighting-only reasons", () => {
    // This is the reason a band crossing forced a full rebuild. Documented so
    // that widening LIGHTING_ONLY_REASONS to include it stays a deliberate act:
    // the band genuinely changes which metric geometry exists.
    expect(LIGHTING_ONLY_REASONS & REBUILD_REASON.ROAD_VISUAL_BAND).toBe(0);
    expect(LIGHTING_ONLY_REASONS & REBUILD_REASON.NIGHT_BAND).not.toBe(0);
    expect(LIGHTING_ONLY_REASONS & REBUILD_REASON.LAMP_BAND).not.toBe(0);
    expect(LIGHTING_ONLY_REASONS & REBUILD_REASON.EMISSION_BAND).not.toBe(0);
  });

  it("keeps night, lamp and emission changes off the physical rebuild path", () => {
    // A lighting change must not reconstruct pavement, shoulders or markings.
    for (const reason of [
      REBUILD_REASON.NIGHT_BAND,
      REBUILD_REASON.LAMP_BAND,
      REBUILD_REASON.EMISSION_BAND
    ]) {
      expect(selectRebuildMode(reason, true, false)).toBe("lighting");
    }
    expect(selectRebuildMode(LIGHTING_ONLY_REASONS, true, false)).toBe("lighting");
  });

  it("still takes the full path when a lighting reason is mixed with a structural one", () => {
    expect(
      selectRebuildMode(REBUILD_REASON.NIGHT_BAND | REBUILD_REASON.ROAD_VISUAL_BAND, true, false)
    ).toBe("full");
    // Bridge colour lives in a PolylineCollection material with no per-instance
    // attribute, so a bridge tile cannot take the lighting shortcut.
    expect(selectRebuildMode(REBUILD_REASON.NIGHT_BAND, true, true)).toBe("full");
  });

  it("reuses a retained representation across a relevance round trip", () => {
    // CORE -> MID -> CORE at an unchanged semantic revision must be answerable
    // from what is already retained, never by reconstructing FULL_METRIC.
    const retained: RetainedRoadTierState = {
      fullMetric: true,
      surface: true,
      corridor: true,
      majorNetwork: true
    };
    expect(canReuseRoadRepresentationTier(retained, "FULL_METRIC")).toBe(true);
    expect(canReuseRoadRepresentationTier(retained, "CORRIDOR")).toBe(true);
    expect(canReuseRoadRepresentationTier(retained, "FULL_METRIC")).toBe(true);
  });

  it("serves a SURFACE request from a retained FULL_METRIC representation", () => {
    const demoted: RetainedRoadTierState = {
      fullMetric: true,
      surface: false,
      corridor: false,
      majorNetwork: false
    };
    expect(canReuseRoadRepresentationTier(demoted, "SURFACE")).toBe(true);
    // But a corridor is not implied by metric detail; it is a different owner.
    expect(canReuseRoadRepresentationTier(demoted, "CORRIDOR")).toBe(false);
  });

  it("groups submission-compatible road instances under one owner key", () => {
    const base = {
      spatialChunk: "13/4085/2725#0",
      tier: "FULL_METRIC" as const,
      kind: "near-surface-metric" as const,
      clampMode: "ground" as const,
      appearance: "PerInstanceColorAppearance",
      translucent: false,
      styleBucket: "asphalt"
    };
    // Feature identity is deliberately not part of the key.
    expect(roadVisualBatchKey(base)).toBe(roadVisualBatchKey({ ...base }));
    // Genuinely incompatible render state must not share an owner.
    expect(roadVisualBatchKey({ ...base, translucent: true })).not.toBe(roadVisualBatchKey(base));
    expect(roadVisualBatchKey({ ...base, clampMode: "elevated" })).not.toBe(
      roadVisualBatchKey(base)
    );
    expect(roadVisualBatchKey({ ...base, tier: "CORRIDOR" })).not.toBe(roadVisualBatchKey(base));
  });
});
