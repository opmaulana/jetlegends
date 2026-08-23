/** FNV-1a gives stable unsigned seeds in both the compiler and browser. */
export function stableUrbanSeed(value) {
  let result = 2_166_136_261;
  for (const character of String(value)) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 16_777_619);
  }
  return result >>> 0;
}

export function urbanChannelSeed(sourceId, channel) {
  return stableUrbanSeed(`${sourceId}:${channel}`);
}

export function urbanUnit(seed) {
  return (seed >>> 0) / 0x1_0000_0000;
}

/**
 * A coordinate-stable district seed. The default cell is roughly 1.5–2.2 km
 * across in inhabited latitudes: large enough to correlate a neighbourhood,
 * small enough that a whole city does not collapse into one style.
 */
export function urbanDistrictSeed(longitude, latitude, cellDegrees = 0.02) {
  const x = Math.floor((Number(longitude) + 180) / cellDegrees);
  const y = Math.floor((Number(latitude) + 90) / cellDegrees);
  return stableUrbanSeed(`district:${x}:${y}`);
}
