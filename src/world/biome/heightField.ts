import * as THREE from "three";
import { BiomeSystem, type BiomeId } from "./BiomeSystem";
import { globalNoise } from "../../utils/noise";
import { applyAirportFlattening } from "../airport/AirportRegistry";

/**
 * Deterministic biome-aware height function. This is the **single source of
 * truth** for the streaming world's elevation at any (x, z) coordinate.
 *
 * Each biome defines its own height profile:
 *  - Ocean biomes are flat below sea level.
 *  - Desert/savanna are gently rolling.
 *  - Alpine/canyon are steep and tall.
 *  - Tropical has low islands poking above a shallow seabed.
 *
 * The function is fully deterministic (same seed + coords = same height every
 * time) so chunks can be independently generated in any order.
 */
const SEA_LEVEL = 0;
const BASE_SCALE = 0.0006; // metres per noise unit
const WARP_SCALE = 0.0003;
const WARP_STRENGTH = 160;

/** Local fractal Brownian motion. Output is roughly -1..1. */
function fbm(x: number, z: number, octaves = 4): number {
  let total = 0;
  let amplitude = 1;
  let frequency = 1;
  let normalisation = 0;
  for (let i = 0; i < octaves; i += 1) {
    total += globalNoise.noise2D(x * frequency, z * frequency) * amplitude;
    normalisation += amplitude;
    amplitude *= 0.5;
    frequency *= 2.03;
  }
  return total / normalisation;
}

/**
 * Carve inland lakes and ponds, and raise island chains offshore.
 *
 * Both use a separate low-frequency noise field from the terrain itself, so
 * water bodies land where the main height field did not already put a valley —
 * which is what stops every lake sitting in the same handful of basins.
 */
function waterFeatures(biome: BiomeId, wx: number, wz: number, height: number): number {
  const isOcean = biome === "ocean_deep" || biome === "ocean_shallow";

  if (isOcean) {
    // Island chains: only where the basin noise peaks sharply, so islands are
    // occasional landmarks rather than a uniform archipelago.
    const island = fbm(wx * 0.00022 + 917, wz * 0.00022 - 431);
    // fbm spans about -1..1, so this threshold keeps islands to the upper tail.
    const peak = Math.max(0, island - 0.38) / 0.62;
    if (peak <= 0) return height;
    const relief = fbm(wx * 0.0016, wz * 0.0016, 3) * 26;
    // Smooth shoulder so islands rise out of the water instead of stamping in.
    return height + peak * peak * (130 + relief);
  }

  // Inland water: a basin field carves depressions below the local ground.
  const basin = fbm(wx * 0.00035 - 233, wz * 0.00035 + 611);
  const pool = Math.max(0, basin - 0.42) / 0.58;
  if (pool <= 0) return height;
  // Depth grows with the basin strength; the largest become proper lakes.
  const depth = pool * pool * 120;
  return height - depth;
}

function biomeHeightProfile(biome: BiomeId, noiseVal: number, detailNoise: number): number {
  // Ocean biomes: flat seabed with gentle undulation.
  if (biome === "ocean_deep") return -180 + noiseVal * 30;
  if (biome === "ocean_shallow") return -35 + noiseVal * 15;

  // Land biomes: each has its own amplitude + shape.
  switch (biome) {
    case "alpine":
      // Sharp peaks, high amplitude. Use abs(noise) for ridgelines.
      return 200 + Math.abs(noiseVal) * 800 + detailNoise * 120;
    case "desert":
      // Gentle dunes.
      return 30 + noiseVal * 80 + Math.abs(detailNoise) * 25;
    case "tropical":
      // Low islands: mostly near sea level with occasional hills.
      return Math.max(SEA_LEVEL + 3, 15 + noiseVal * 60 + detailNoise * 20);
    case "tundra":
      // Broad, rolling hills with occasional crags.
      return 50 + noiseVal * 250 + detailNoise * 50;
    case "canyon":
      // Plateaus cut by deep channels. Use ridged noise for mesa tops.
      return 100 + Math.abs(noiseVal) * 450 + detailNoise * 80;
    case "savanna":
      // Very gentle terrain with scattered termite mounds (detail).
      return 40 + noiseVal * 100 + detailNoise * 18;
    default:
      return noiseVal * 200;
  }
}

/**
 * Multi-octave height noise at (wx, wz) with domain warping. Returns two
 * values: the base large-scale noise and a finer detail noise for layering.
 */
function sampleHeightNoise(
  wx: number,
  wz: number,
  seed: number
): { base: number; detail: number } {
  // Domain warp for organic, non-grid terrain.
  const wx0 = wx + globalNoise.noise2D(wx * WARP_SCALE + seed, wz * WARP_SCALE + 1.3) * WARP_STRENGTH;
  const wz0 = wz + globalNoise.noise2D(wx * WARP_SCALE + 5.7 + seed, wz * WARP_SCALE + 8.1) * WARP_STRENGTH;

  // Base: 4 octaves of large-scale shape.
  let base = 0;
  base += globalNoise.noise2D(wx0 * BASE_SCALE, wz0 * BASE_SCALE) * 1.0;
  base += globalNoise.noise2D(wx0 * BASE_SCALE * 2.1, wz0 * BASE_SCALE * 2.1) * 0.5;
  base += globalNoise.noise2D(wx0 * BASE_SCALE * 4.3, wz0 * BASE_SCALE * 4.3) * 0.25;
  base += globalNoise.noise2D(wx0 * BASE_SCALE * 8.0, wz0 * BASE_SCALE * 8.0) * 0.125;
  base /= 1.875; // normalise to ~(-1, 1)

  // Detail: higher-frequency for surface roughness.
  let detail = 0;
  const ds = 0.0025;
  detail += globalNoise.noise2D(wx * ds, wz * ds) * 0.6;
  detail += globalNoise.noise2D(wx * ds * 3.0, wz * ds * 3.0) * 0.3;
  detail += globalNoise.noise2D(wx * ds * 7.0, wz * ds * 7.0) * 0.15;
  detail /= 1.05;

  return { base, detail };
}

/**
 * Get the terrain height at world-space (x, z) using biome-aware generation.
 * For the **legacy single map** (seed === -1), delegates to the original
 * noise-based height function so existing call-sites see zero change.
 */
export function getHeight(
  wx: number,
  wz: number,
  biomeSys: BiomeSystem,
  seed: number
): number {
  if (seed === -1) {
    // Legacy mode: use the original fixed-map height function.
    return legacyHeight(wx, wz);
  }

  const biome = biomeSys.sampleBiome(wx, wz);
  const { base, detail } = sampleHeightNoise(wx, wz, seed);
  const shaped = biomeHeightProfile(biome, base, detail);
  const raw = waterFeatures(biome, wx, wz, shaped);

  // Airfields flatten the ground they sit on. This has to happen here, in the
  // one function both the terrain mesh and the flight model's ground collision
  // read from — otherwise the runway you can see and the runway you land on
  // would be at different heights.
  return applyAirportFlattening(wx, wz, raw);
}

/**
 * Get the slope (gradient magnitude) at (wx, wz) via central differences.
 * Used by thermals/ridge-lift in Layer 3.
 */
export function getSlope(wx: number, wz: number, biomeSys: BiomeSystem, seed: number): THREE.Vector2 {
  const step = 10;
  const hL = getHeight(wx - step, wz, biomeSys, seed);
  const hR = getHeight(wx + step, wz, biomeSys, seed);
  const hD = getHeight(wx, wz - step, biomeSys, seed);
  const hU = getHeight(wx, wz + step, biomeSys, seed);
  return new THREE.Vector2((hR - hL) / (2 * step), (hU - hD) / (2 * step));
}

/**
 * Legacy height function — the original torus-wrapped 4D noise from
 * noise.ts. Used when seed === -1 to preserve the classic single-map world.
 */
function legacyHeight(wx: number, wz: number): number {
  const WORLD_SIZE = 7200;
  const n = globalNoise.fbm2DTiled(wx, wz, WORLD_SIZE, WORLD_SIZE, 5, 0.48);
  const normalizedN = (n + 1) * 0.5;
  const shapedN = Math.pow(normalizedN, 1.8);
  return shapedN * 950 - 60;
}

/**
 * Public accessor used by FlightModel and other systems that need a simple
 * (x, z) → height function. The game stores the active BiomeSystem + seed
 * on the global window so no import chain is needed.
 */
export function getTerrainHeight(x: number, z: number): number {
  // If the streaming world is active, use it. Otherwise fall back to legacy.
  const ctx = (window as unknown as Record<string, unknown>).__JL_WORLD_CTX__;
  if (ctx) {
    const { biomeSys, seed } = ctx as { biomeSys: BiomeSystem; seed: number };
    return getHeight(x, z, biomeSys, seed);
  }
  return legacyHeight(x, z);
}
