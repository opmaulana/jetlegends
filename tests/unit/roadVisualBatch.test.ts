import { describe, expect, it } from "vitest";

import {
  capRoadRepresentationTier,
  canReuseRoadRepresentationTier,
  roadVisualBatchKey
} from "../../src/world/roads/RoadVisualBatch";

const base = {
  spatialChunk: "13/4085/2724:0",
  tier: "FULL_METRIC" as const,
  kind: "surface-ground" as const,
  clampMode: "ground" as const,
  appearance: "polyline-color",
  translucent: false,
  styleBucket: "road"
};

describe("road visual batch compatibility", () => {
  it("produces a deterministic minimal key without feature identity", () => {
    expect(roadVisualBatchKey(base)).toBe(roadVisualBatchKey({ ...base }));
    expect(roadVisualBatchKey(base)).not.toContain("segment-");
  });

  it("separates incompatible material, transparency, and elevation state", () => {
    const key = roadVisualBatchKey(base);
    expect(roadVisualBatchKey({ ...base, appearance: "glow" })).not.toBe(key);
    expect(roadVisualBatchKey({ ...base, translucent: true })).not.toBe(key);
    expect(
      roadVisualBatchKey({
        ...base,
        kind: "bridge-elevated",
        clampMode: "elevated"
      })
    ).not.toBe(key);
  });

  it("keeps spatial chunks separate while grouping compatible instances inside one chunk", () => {
    expect(roadVisualBatchKey({ ...base, spatialChunk: "chunk-a" })).not.toBe(
      roadVisualBatchKey({ ...base, spatialChunk: "chunk-b" })
    );
  });

  it("reuses only a fully prepared compatible tier", () => {
    const retained = {
      fullMetric: true,
      surface: false,
      corridor: true,
      majorNetwork: false
    };
    expect(canReuseRoadRepresentationTier(retained, "FULL_METRIC")).toBe(true);
    expect(canReuseRoadRepresentationTier(retained, "CORRIDOR")).toBe(true);
    expect(canReuseRoadRepresentationTier(retained, "SURFACE")).toBe(true);
    expect(canReuseRoadRepresentationTier(retained, "MAJOR_NETWORK")).toBe(false);
  });

  it("exposes a fidelity ceiling independently of world relevance", () => {
    expect(capRoadRepresentationTier("FULL_METRIC", "CORRIDOR")).toBe("CORRIDOR");
    expect(capRoadRepresentationTier("MAJOR_NETWORK", "CORRIDOR")).toBe("MAJOR_NETWORK");
  });
});
