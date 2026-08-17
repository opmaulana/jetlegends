/**
 * Server-side Web Mercator tile addressing.
 *
 * Deliberately the same maths as `src/world/semantic/SemanticWorld.ts` —
 * `tests/unit/worldServerClientParity.test.ts` asserts the two agree for a spread
 * of addresses including the date line and the Mercator latitude clamp, so a
 * divergence between compiler and runtime fails a test instead of producing
 * tiles the client addresses differently.
 */
export const MERCATOR_LATITUDE_LIMIT = 85.05112878;

export function webMercatorTileFor(latitudeDegrees, longitudeDegrees, zoom) {
  const z = Math.max(0, Math.floor(zoom));
  const scale = 2 ** z;
  const longitude = ((((longitudeDegrees + 180) % 360) + 360) % 360) - 180;
  const latitude = Math.max(
    -MERCATOR_LATITUDE_LIMIT,
    Math.min(MERCATOR_LATITUDE_LIMIT, latitudeDegrees)
  );
  const latRadians = (latitude * Math.PI) / 180;
  return {
    z,
    x: Math.max(0, Math.min(scale - 1, Math.floor(((longitude + 180) / 360) * scale))),
    y: Math.max(
      0,
      Math.min(scale - 1, Math.floor((1 - Math.asinh(Math.tan(latRadians)) / Math.PI) * 0.5 * scale))
    )
  };
}

export function semanticTileBoundsFor({ z, x, y }) {
  const scale = 2 ** z;
  const longitude = (value) => (value / scale) * 360 - 180;
  const latitude = (value) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * value) / scale))) * 180) / Math.PI;
  return {
    west: longitude(x),
    east: longitude(x + 1),
    north: latitude(y),
    south: latitude(y + 1)
  };
}

/**
 * Bounding box grown by `haloDegrees` on each side.
 *
 * The compiler needs this because road topology does not stop at a tile edge: a
 * connector referenced by a segment inside the tile may itself lie just outside
 * it, and dropping it would break RoadGraph continuity at the boundary.
 */
export function boundsWithHalo(bounds, haloDegrees) {
  const halo = Math.max(0, haloDegrees);
  return {
    west: bounds.west - halo,
    east: bounds.east + halo,
    south: Math.max(-90, bounds.south - halo),
    north: Math.min(90, bounds.north + halo)
  };
}

/** Union of several tile bounds, used when clustering nearby missing tiles. */
export function unionBounds(boundsList) {
  if (boundsList.length === 0) throw new Error("unionBounds requires at least one bounds.");
  let west = 180;
  let east = -180;
  let south = 90;
  let north = -90;
  for (const bounds of boundsList) {
    west = Math.min(west, bounds.west);
    east = Math.max(east, bounds.east);
    south = Math.min(south, bounds.south);
    north = Math.max(north, bounds.north);
  }
  return { west, east, south, north };
}

export function tileKey({ z, x, y }) {
  return `${z}/${x}/${y}`;
}
