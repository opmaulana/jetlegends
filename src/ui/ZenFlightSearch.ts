import type { ZenTarget } from "../game/store";

/** Accept "latitude, longitude" so every point on Earth remains selectable. */
export function parseCoordinateTarget(query: string): ZenTarget | null {
  const match = query.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return {
    mode: "overfly",
    name: `${latitude.toFixed(4)}°, ${longitude.toFixed(4)}°`,
    country: "Selected world coordinate",
    latitude,
    longitude
  };
}
