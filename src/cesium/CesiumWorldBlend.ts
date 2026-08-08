/**
 * Share the world between the near-field procedural renderer and Cesium.
 *
 * The procedural globe carries the expensive ecology/material detail close to
 * the aircraft.  Cesium carries the global terrain/imagery pyramid and becomes
 * the complete surface at cruise height.  Keeping a broad smooth transition
 * prevents a hard "terrain pop" while ensuring the hand-off happens only after
 * the procedural surface has already faded toward observed satellite colour.
 */
export function proceduralWorldOpacityForAltitude(
  altitudeAboveGroundMeters: number,
  transitionStartMeters: number,
  transitionEndMeters: number
): number {
  const altitude = Math.max(0, altitudeAboveGroundMeters);
  const start = Math.max(0, transitionStartMeters);
  const end = Math.max(start + 1, transitionEndMeters);
  if (altitude <= start) return 1;
  if (altitude >= end) return 0;

  const linear = (altitude - start) / (end - start);
  // Smootherstep has zero slope at both ends, so neither renderer flashes as it
  // enters or leaves the blend band.
  const smooth = linear * linear * linear * (linear * (linear * 6 - 15) + 10);
  return 1 - smooth;
}
