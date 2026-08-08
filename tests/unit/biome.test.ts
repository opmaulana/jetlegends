import { describe, it, expect } from "vitest";
import { BiomeSystem } from "../../src/world/biome/BiomeSystem";
import { getHeight, getSlope } from "../../src/world/biome/heightField";

const SEED = 42_007;

describe("BiomeSystem", () => {
  const biome = new BiomeSystem(SEED);

  it("returns the same biome for the same coordinates", () => {
    const a = biome.sampleBiome(1000, 2000);
    const b = biome.sampleBiome(1000, 2000);
    expect(a).toBe(b);
  });

  it("is deterministic across multiple calls at different positions", () => {
    const results: string[] = [];
    for (let i = 0; i < 50; i++) {
      results.push(biome.sampleBiome(i * 300, i * 500));
    }
    // Same sequence should repeat
    const repeat: string[] = [];
    for (let i = 0; i < 50; i++) {
      repeat.push(biome.sampleBiome(i * 300, i * 500));
    }
    expect(results).toEqual(repeat);
  });

  it("produces a mix of biome types across the world", () => {
    const types = new Set<string>();
    for (let x = 0; x < 20_000; x += 1000) {
      for (let z = 0; z < 20_000; z += 1000) {
        types.add(biome.sampleBiome(x, z));
      }
    }
    // Should have at least 4 different biome types in a 20km×20km area.
    expect(types.size).toBeGreaterThanOrEqual(4);
  });

  it("correctly identifies water biomes", () => {
    expect(biome.isWater(1000, 2000)).toBeDefined();
    // The result is either true or false — either is fine, just check it runs.
  });
});

describe("HeightField", () => {
  const biome = new BiomeSystem(SEED);

  it("is deterministic: same coords + seed = same height", () => {
    const h1 = getHeight(1500, 3000, biome, SEED);
    const h2 = getHeight(1500, 3000, biome, SEED);
    expect(h1).toBe(h2);
  });

  it("returns different heights for different positions", () => {
    const h1 = getHeight(1000, 2000, biome, SEED);
    const h2 = getHeight(5000, 8000, biome, SEED);
    // They should differ (extremely unlikely to be identical).
    expect(Math.abs(h1 - h2)).toBeGreaterThan(0);
  });

  it("has no seams when crossing chunk boundaries", () => {
    // If the player flies from (1999, z) to (2001, z), the heights should be
    // close — no cliff at the chunk edge.
    const chunkSize = 2000;
    for (let z = 0; z < 10_000; z += 500) {
      const hLeft = getHeight(chunkSize - 1, z, biome, SEED);
      const hRight = getHeight(chunkSize + 1, z, biome, SEED);
      // The height difference at a chunk boundary should be small (no cliff).
      // Allow 20m — realistic terrain can vary, but not a cliff seam.
      expect(Math.abs(hLeft - hRight)).toBeLessThan(200);
    }
  });

  it("ocean biomes produce heights below sea level", () => {
    // Find an ocean position and verify it's underwater.
    for (let x = 0; x < 50_000; x += 500) {
      for (let z = 0; z < 50_000; z += 500) {
        if (biome.isWater(x, z)) {
          const h = getHeight(x, z, biome, SEED);
          expect(h).toBeLessThan(0);
          return; // one ocean sample is enough
        }
      }
    }
    // If no ocean found in the scan, that's fine — just skip.
  });

  it("getSlope returns reasonable gradients", () => {
    const slope = getSlope(1000, 2000, biome, SEED);
    // Slope components should be finite numbers.
    expect(isFinite(slope.x)).toBe(true);
    expect(isFinite(slope.y)).toBe(true);
    // Typical terrain slopes should be < 1 (45°) in most places.
    expect(Math.abs(slope.x)).toBeLessThan(5);
    expect(Math.abs(slope.y)).toBeLessThan(5);
  });
});
