export const PLANETARY_DEBUG_MODES = [
  "FINAL",
  "WATER SEMANTICS",
  "HYDRORIVERS",
  "JRC OCCURRENCE",
  "JRC SEASONALITY",
  "RIVER FLOW",
  "BATHYMETRY",
  "OCEAN COLOUR",
  "OCEAN WAVES",
  "OCEAN CURRENTS",
  "REGIONAL CHARACTER",
  "LAND USE",
  "INFRASTRUCTURE",
  "PLACES",
  "GHSL HEIGHT",
  "GHSL MORPHOLOGY",
  "BUILDING GRAMMAR",
  "SATELLITE CLOUD MASK",
  "SATELLITE AUTHORITY",
  "LIVE CACHE REGIONS",
  "CLOUD TOP",
  "CLOUD OPTICAL DEPTH",
  "CLOUD PHASE",
  "CLOUD STATE",
  "VOLUMETRIC FINAL",
  "ATMOSPHERIC WIND",
  "VERTICAL FLOW",
  "TURBULENCE",
  "TERRAIN FLOW",
  "WAKE VORTICES"
] as const;

export type PlanetaryDebugMode = (typeof PLANETARY_DEBUG_MODES)[number];

export function nextPlanetaryDebugMode(mode: PlanetaryDebugMode): PlanetaryDebugMode {
  const index = PLANETARY_DEBUG_MODES.indexOf(mode);
  return PLANETARY_DEBUG_MODES[(index + 1) % PLANETARY_DEBUG_MODES.length];
}

/** Compact field isolation state; renderers can opt into relevant modes. */
export class PlanetaryDebugController {
  private modeValue: PlanetaryDebugMode = "FINAL";

  constructor() {
    if (!import.meta.env.DEV || typeof window === "undefined") return;
    const requested = new URLSearchParams(window.location.search)
      .get("planetaryDebug")
      ?.toUpperCase();
    if (PLANETARY_DEBUG_MODES.includes(requested as PlanetaryDebugMode)) {
      this.modeValue = requested as PlanetaryDebugMode;
    }
  }

  get mode(): PlanetaryDebugMode {
    return this.modeValue;
  }

  set(mode: PlanetaryDebugMode): void {
    if (import.meta.env.DEV) this.modeValue = mode;
  }

  cycle(): PlanetaryDebugMode {
    this.modeValue = nextPlanetaryDebugMode(this.modeValue);
    return this.modeValue;
  }
}
