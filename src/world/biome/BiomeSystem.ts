import * as THREE from "three";
import { globalNoise } from "../../utils/noise";

// ── Biome enum ──────────────────────────────────────────────────────────────
export type BiomeId =
  | "alpine"
  | "desert"
  | "tropical"
  | "tundra"
  | "canyon"
  | "savanna"
  | "ocean_shallow"
  | "ocean_deep";

// ── Biome descriptor ───────────────────────────────────────────────────────
export interface BiomeDef {
  id: BiomeId;
  /** Display name for the UI / map. */
  name: string;
  /** Base colour of the ground surface. */
  groundColor: THREE.Color;
  /** Altitude range this biome favours (metres). */
  altitudeRange: { min: number; max: number };
  /** How jagged the terrain is here (0 = flat, 1 = extreme). */
  roughness: number;
  /** Base temperature bias (-1 cold … +1 hot). */
  temperatureBias: number;
  /** Flora density multiplier (0 = barren, 1 = dense forest). */
  floraDensity: number;
  /** Weather bias: chance of storm per hour, 0..1. */
  stormChance: number;
  /** Can an airport land here? */
  canHaveAirport: boolean;
  /** POI types this biome naturally spawns. */
  poiTypes: string[];
}

// ── Lookup table ────────────────────────────────────────────────────────────
const BIOME_DEFS: Record<BiomeId, BiomeDef> = {
  alpine: {
    id: "alpine", name: "Alpine",
    groundColor: new THREE.Color(0x3c7d3c),
    altitudeRange: { min: 400, max: 1200 }, roughness: 0.75,
    temperatureBias: -0.5, floraDensity: 0.3, stormChance: 0.25,
    canHaveAirport: true, poiTypes: ["mountain_pass", "ski_lodge", "glacier"]
  },
  desert: {
    id: "desert", name: "Desert",
    groundColor: new THREE.Color(0xd2b48c),
    altitudeRange: { min: -40, max: 350 }, roughness: 0.25,
    temperatureBias: 0.8, floraDensity: 0.02, stormChance: 0.05,
    canHaveAirport: true, poiTypes: ["oasis", "ruins", "canyon_arch"]
  },
  tropical: {
    id: "tropical", name: "Tropical Archipelago",
    groundColor: new THREE.Color(0x4a9e4a),
    altitudeRange: { min: -30, max: 200 }, roughness: 0.35,
    temperatureBias: 0.6, floraDensity: 0.95, stormChance: 0.35,
    canHaveAirport: true, poiTypes: ["volcano", "lagoon", "shipwreck"]
  },
  tundra: {
    id: "tundra", name: "Arctic Tundra",
    groundColor: new THREE.Color(0x8fa4a8),
    altitudeRange: { min: -20, max: 500 }, roughness: 0.45,
    temperatureBias: -0.9, floraDensity: 0.05, stormChance: 0.3,
    canHaveAirport: true, poiTypes: ["ice_cave", "research_station", "aurora_point"]
  },
  canyon: {
    id: "canyon", name: "Canyonlands",
    groundColor: new THREE.Color(0xc47d3a),
    altitudeRange: { min: 0, max: 600 }, roughness: 0.85,
    temperatureBias: 0.3, floraDensity: 0.08, stormChance: 0.15,
    canHaveAirport: true, poiTypes: ["canyon_arch", "mesa", "ancient_bridge"]
  },
  savanna: {
    id: "savanna", name: "Savanna",
    groundColor: new THREE.Color(0x8cb349),
    altitudeRange: { min: -10, max: 300 }, roughness: 0.2,
    temperatureBias: 0.4, floraDensity: 0.4, stormChance: 0.2,
    canHaveAirport: true, poiTypes: ["watering_hole", "baobab_grove", "safari_camp"]
  },
  ocean_shallow: {
    id: "ocean_shallow", name: "Shallow Sea",
    groundColor: new THREE.Color(0x0f3d57),
    altitudeRange: { min: -200, max: -10 }, roughness: 0.05,
    temperatureBias: 0.0, floraDensity: 0, stormChance: 0.4,
    canHaveAirport: false, poiTypes: ["carrier_fleet", "lighthouse", "atoll"]
  },
  ocean_deep: {
    id: "ocean_deep", name: "Deep Ocean",
    groundColor: new THREE.Color(0x061e30),
    altitudeRange: { min: -1000, max: -200 }, roughness: 0.02,
    temperatureBias: 0.0, floraDensity: 0, stormChance: 0.5,
    canHaveAirport: false, poiTypes: ["carrier_fleet"]
  }
};

// ── BiomeSystem ─────────────────────────────────────────────────────────────
/**
 * Deterministic biome map driven by a single world seed. Uses domain-warped
 * multi-octave noise so biomes form natural-looking blobs rather than grid
 * artifacts. Completely deterministic: same seed + coordinates = same biome
 * every time, which is critical for the streaming chunk system.
 */
export class BiomeSystem {
  private seed: number;

  constructor(seed = 42_007) {
    this.seed = seed;
  }

  getDef(id: BiomeId): BiomeDef {
    return BIOME_DEFS[id];
  }

  allDefs(): BiomeDef[] {
    return Object.values(BIOME_DEFS);
  }

  /**
   * Sample the biome at any world-space (x, z) coordinate. The algorithm is:
   *  1. Domain-warp the input coordinates using two offset noise fields so
   *     the noise field itself is "stirred", producing organic biome shapes.
   *  2. Sample the warped coordinates through multi-octave noise → a value in
   *     roughly (-1, 1).
   *  3. Quantise that value into one of the biome bands.
   *
   * The domain warp ensures that nearby positions share similar biomes
   * (no sharp grid-line transitions) while the quantisation guarantees a
   * well-mixed palette across the world.
   */
  sampleBiome(wx: number, wz: number): BiomeId {
    const scale = 0.00045; // ~2200 m per biome "cell"
    const warpScale = 0.00025;
    const warpStrength = 280; // metres of domain warp

    // Domain warp: stir the sample coordinates.
    const wx0 = wx + globalNoise.noise2D(wx * warpScale + this.seed, wz * warpScale + 1.3) * warpStrength;
    const wz0 = wz + globalNoise.noise2D(wx * warpScale + 5.7 + this.seed, wz * warpScale + 8.1) * warpStrength;

    // Multi-octave sample on warped coordinates.
    let n = 0;
    n += globalNoise.noise2D(wx0 * scale, wz0 * scale) * 1.0;
    n += globalNoise.noise2D(wx0 * scale * 2.1, wz0 * scale * 2.1) * 0.5;
    n += globalNoise.noise2D(wx0 * scale * 4.3, wz0 * scale * 4.3) * 0.25;
    n /= 1.75; // normalise to ~(-1, 1)

    // Quantise into biome bands. Bands chosen so ocean surrounds land and the
    // rarer biomes (canyon, tundra) appear less frequently.
    if (n < -0.38) return "ocean_deep";
    if (n < -0.15) return "ocean_shallow";
    if (n < 0.05) return "tropical";
    if (n < 0.18) return "savanna";
    if (n < 0.32) return "desert";
    if (n < 0.48) return "canyon";
    if (n < 0.65) return "alpine";
    return "tundra";
  }

  /** Convenience: is this position water? */
  isWater(wx: number, wz: number): boolean {
    const b = this.sampleBiome(wx, wz);
    return b === "ocean_shallow" || b === "ocean_deep";
  }

  /**
   * Water depth at (wx, wz): negative means below sea level. Returns 0 for
   * non-water biomes so callers can `Math.max(getWaterDepth(...), terrainHeight)`
   * to get the effective surface.
   */
  waterDepth(wx: number, wz: number): number {
    const b = this.sampleBiome(wx, wz);
    if (b === "ocean_shallow") return -35;
    if (b === "ocean_deep") return -180;
    return 0;
  }
}
