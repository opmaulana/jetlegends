import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertCompatibleManifest,
  isGlobalAddressable,
  resolveCoverageMode,
  type SemanticWorldManifest
} from "../../src/world/semantic/SemanticWorld";

function baseManifest(): SemanticWorldManifest {
  return {
    schemaVersion: 1,
    tileFormatVersion: 1,
    overtureRelease: "2026-06-17.0",
    overtureSchemaVersion: "v1.17.0",
    generatedAt: "2026-08-17T00:00:00Z",
    tileAddressing: "web-mercator-zxy",
    availableLevels: [10],
    themes: ["transportation", "buildings"],
    roads: { template: "roads/{z}/{x}/{y}.jlst", format: "jlst" },
    buildings: { template: "buildings/{z}/{x}/{y}.jlst", format: "jlst" },
    attribution: ["© Overture Maps Foundation"]
  };
}

function globalManifest(): SemanticWorldManifest {
  return {
    ...baseManifest(),
    coverageMode: "global-addressable",
    worldRevision: "jl-overture-2026-06-17.0-c1",
    compilerVersion: "c1",
    supportedLevels: [12, 13, 14],
    availability: { url: "https://world.test/availability", maximumBatch: 100 }
  };
}

describe("semantic coverage mode", () => {
  it("defaults to indexed-static so every pre-Phase-4.5 manifest keeps its meaning", () => {
    const manifest = baseManifest();
    expect(manifest.coverageMode).toBeUndefined();
    expect(resolveCoverageMode(manifest)).toBe("indexed-static");
    expect(isGlobalAddressable(manifest)).toBe(false);
    expect(() => assertCompatibleManifest(manifest)).not.toThrow();
  });

  it("accepts a complete global-addressable manifest", () => {
    const manifest = globalManifest();
    expect(resolveCoverageMode(manifest)).toBe("global-addressable");
    expect(isGlobalAddressable(manifest)).toBe(true);
    expect(() => assertCompatibleManifest(manifest)).not.toThrow();
  });

  it("rejects an unknown coverage mode instead of guessing", () => {
    const manifest = { ...baseManifest(), coverageMode: "whole-planet" };
    expect(() => assertCompatibleManifest(manifest)).toThrow(/Unsupported semantic coverage mode/);
  });

  it("fails closed when global coverage is missing a required field", () => {
    // Each of these makes lazy coverage unusable, so the manifest must be
    // rejected rather than silently degraded to indexed behaviour.
    const cases: readonly [keyof SemanticWorldManifest, RegExp][] = [
      ["availability", /requires an availability endpoint/],
      ["worldRevision", /requires an immutable worldRevision/],
      ["supportedLevels", /requires supportedLevels/]
    ];
    for (const [field, expected] of cases) {
      const manifest: Record<string, unknown> = { ...globalManifest() };
      delete manifest[field];
      expect(() => assertCompatibleManifest(manifest), field).toThrow(expected);
    }
  });

  it("rejects a non-positive availability batch cap", () => {
    const manifest = {
      ...globalManifest(),
      availability: { url: "https://world.test/availability", maximumBatch: 0 }
    };
    expect(() => assertCompatibleManifest(manifest)).toThrow(/positive maximumBatch/);
  });

  it("still refuses a floating Overture release under either mode", () => {
    expect(() => assertCompatibleManifest({ ...baseManifest(), overtureRelease: "latest" })).toThrow(
      /concrete Overture release/
    );
    expect(() =>
      assertCompatibleManifest({ ...globalManifest(), overtureRelease: "latest" })
    ).toThrow(/concrete Overture release/);
  });

  it("keeps the checked-in regional packs valid and indexed", async () => {
    // Backward-compatibility control: the shipped NYC/Rotterdam manifest must
    // still validate untouched and must not be reinterpreted as lazy coverage.
    const manifest = JSON.parse(
      await readFile(resolve("public/data/semantic/manifest.json"), "utf8")
    ) as SemanticWorldManifest;
    expect(() => assertCompatibleManifest(manifest)).not.toThrow();
    expect(resolveCoverageMode(manifest)).toBe("indexed-static");
    expect(manifest.tileIndex).toBeDefined();
  });
});
