import { activeRoadFlags } from "./RoadSemantics";
import {
  deterministicRoadLightFixtures,
  roadStableUnit,
  type RoadLightFixture
} from "./RoadNightLighting";
import type { RoadClass, RoadGraphTile, RoadSegment } from "./RoadGraph";

export type LampAltitudeBand =
  | "ground"
  | "very-low"
  | "low"
  | "medium"
  | "high"
  | "cruise";

export interface LampAltitudeProfile {
  name: LampAltitudeBand;
  /** Upper edge before upward hysteresis, metres AGL. */
  maximumAltitudeMeters: number;
  /** Outer edge of normal individual-fixture detail. */
  outerRadiusMeters: number;
}

/**
 * Physical individual-lamp bands. Aggregate road/city light carries everything
 * outside these radii. The transitions are deliberately broad and sparse: raw
 * altitude never feeds a continuously changing radius.
 */
export const LAMP_ALTITUDE_PROFILES: readonly LampAltitudeProfile[] = [
  { name: "ground", maximumAltitudeMeters: 120, outerRadiusMeters: 5_000 },
  { name: "very-low", maximumAltitudeMeters: 600, outerRadiusMeters: 4_000 },
  { name: "low", maximumAltitudeMeters: 1_800, outerRadiusMeters: 3_000 },
  { name: "medium", maximumAltitudeMeters: 4_500, outerRadiusMeters: 2_000 },
  { name: "high", maximumAltitudeMeters: 8_000, outerRadiusMeters: 1_000 },
  { name: "cruise", maximumAltitudeMeters: Number.POSITIVE_INFINITY, outerRadiusMeters: 500 }
];

/**
 * Measured Heathrow near-field population scale. The 5 km horizon still keeps
 * a dense local network at this threshold while avoiding the old 12.5k-wide
 * billboard population. Aggregate glow remains independent and unchanged.
 */
export const LAMP_NORMAL_DENSITY_SCALE = 0.8;

/** Hysteresis at each finite altitude boundary, in metres. */
export const LAMP_ALTITUDE_HYSTERESIS_METERS = [30, 90, 220, 500, 900] as const;

export type LampSpeedBand = "stationary-taxi" | "low-speed" | "flight" | "high-speed";

export interface LampSpeedProfile {
  name: LampSpeedBand;
  maximumSpeedMetersPerSecond: number;
  /** Extra outer-band admission only; never changes density of existing tiles. */
  prewarmMeters: number;
}

export const LAMP_SPEED_PROFILES: readonly LampSpeedProfile[] = [
  { name: "stationary-taxi", maximumSpeedMetersPerSecond: 18, prewarmMeters: 0 },
  { name: "low-speed", maximumSpeedMetersPerSecond: 70, prewarmMeters: 1_000 },
  { name: "flight", maximumSpeedMetersPerSecond: 180, prewarmMeters: 2_000 },
  { name: "high-speed", maximumSpeedMetersPerSecond: Number.POSITIVE_INFINITY, prewarmMeters: 3_000 }
];

export const LAMP_SPEED_HYSTERESIS_METERS_PER_SECOND = [3, 10, 20] as const;

export const LAMP_DENSITY_BANDS: readonly { maxRatio: number; density: number }[] = [
  { maxRatio: 0.25, density: 1 },
  { maxRatio: 0.5, density: 0.6 },
  { maxRatio: 0.75, density: 0.32 },
  { maxRatio: 1, density: 0.16 }
];

export const LAMP_EMERGENCY_TIERS: readonly number[] = [1, 0.75, 0.5, 0.375, 0.25];
export const LAMP_GUARD_ENTER_RATIO = 1.15;
export const LAMP_GUARD_EXIT_RATIO = 0.8;
export const LAMP_GUARD_DWELL = 6;
export const LAMP_GUARD_RECOVER_DWELL = 24;
export const LAMP_HORIZON_EXIT_RATIO = 1.2;

const LAMP_CLASS_RANK: Readonly<Partial<Record<RoadClass, number>>> = {
  motorway: 0,
  trunk: 1,
  primary: 2,
  secondary: 3,
  tertiary: 4,
  residential: 5,
  living_street: 6
};

/** Minimum normal density that preserves London's arterial skeleton. */
const LAMP_CLASS_DENSITY_FLOOR: Readonly<Partial<Record<RoadClass, number>>> = {
  motorway: 0.75,
  trunk: 0.7,
  primary: 0.55,
  secondary: 0.32,
  tertiary: 0.18
};

export interface CachedRoadLampFixture {
  fixture: RoadLightFixture;
  roadClass: RoadClass;
  selectionUnit: number;
}

export interface CachedConnectorLampFixture {
  id: string;
  longitude: number;
  latitude: number;
  importantRoads: number;
  selectionUnit: number;
}

export interface RoadLampFixtureMetadata {
  semanticBand: number;
  road: readonly CachedRoadLampFixture[];
  connectors: readonly CachedConnectorLampFixture[];
}

export interface LampSelectionCounts {
  road: number;
  connectors: number;
}

function clampNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function bandWithHysteresis(
  value: number,
  previousBand: number,
  upperBounds: readonly number[],
  hysteresis: readonly number[]
): number {
  const maximumBand = upperBounds.length;
  if (previousBand < 0 || previousBand > maximumBand) {
    const found = upperBounds.findIndex((upper) => value <= upper);
    return found < 0 ? maximumBand : found;
  }
  let band = previousBand;
  while (band < maximumBand && value > upperBounds[band] + (hysteresis[band] ?? 0)) band += 1;
  while (
    band > 0 &&
    value < upperBounds[band - 1] - (hysteresis[band - 1] ?? 0)
  )
    band -= 1;
  return band;
}

export function lampAltitudeBandFor(altitudeMeters: number, previousBand = -1): number {
  return bandWithHysteresis(
    clampNonNegative(altitudeMeters),
    previousBand,
    LAMP_ALTITUDE_PROFILES.slice(0, -1).map((profile) => profile.maximumAltitudeMeters),
    LAMP_ALTITUDE_HYSTERESIS_METERS
  );
}

export function lampSpeedBandFor(speedMetersPerSecond: number, previousBand = -1): number {
  return bandWithHysteresis(
    clampNonNegative(speedMetersPerSecond),
    previousBand,
    LAMP_SPEED_PROFILES.slice(0, -1).map((profile) => profile.maximumSpeedMetersPerSecond),
    LAMP_SPEED_HYSTERESIS_METERS_PER_SECOND
  );
}

export function lampAltitudeProfile(band: number): LampAltitudeProfile {
  return LAMP_ALTITUDE_PROFILES[
    Math.max(0, Math.min(LAMP_ALTITUDE_PROFILES.length - 1, band))
  ];
}

export function lampSpeedProfile(band: number): LampSpeedProfile {
  return LAMP_SPEED_PROFILES[Math.max(0, Math.min(LAMP_SPEED_PROFILES.length - 1, band))];
}

/**
 * Symmetric distance-band hysteresis. A tile must clear either side of its
 * current boundary before changing density.
 */
export function lampBandForRatio(ratio: number, previousBand = -1): number {
  const margin = 0.04;
  if (previousBand >= 0 && previousBand < LAMP_DENSITY_BANDS.length) {
    const lower = previousBand === 0 ? 0 : LAMP_DENSITY_BANDS[previousBand - 1].maxRatio;
    const upper = LAMP_DENSITY_BANDS[previousBand].maxRatio;
    if (ratio >= lower - margin && ratio <= upper + margin) return previousBand;
  }
  return LAMP_DENSITY_BANDS.findIndex((band) => ratio <= band.maxRatio);
}

export function lampBandDensity(band: number): number {
  return band < 0 ? 0 : (LAMP_DENSITY_BANDS[band]?.density ?? 0);
}

export function lampHorizonState(
  distanceMeters: number,
  radiusMeters: number,
  previouslyInside: boolean
): boolean {
  if (radiusMeters <= 0) return false;
  return previouslyInside
    ? distanceMeters <= radiusMeters * LAMP_HORIZON_EXIT_RATIO
    : distanceMeters <= radiusMeters;
}

export function lampDensityBand(density: number): number {
  if (density <= 0) return 0;
  return Math.max(1, Math.round(density * 32));
}

export function lampClassRank(roadClass: string): number {
  return LAMP_CLASS_RANK[roadClass as RoadClass] ?? 7;
}

export function lampPrioritisedSegments(segments: readonly RoadSegment[]): RoadSegment[] {
  return [...segments].sort((a, b) => {
    const rank = lampClassRank(a.roadClass) - lampClassRank(b.roadClass);
    return rank !== 0 ? rank : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function lampRoadDensityThreshold(
  localDensity: number,
  roadClass: RoadClass,
  emergencyScale = 1
): number {
  if (localDensity <= 0) return 0;
  return Math.min(
    1,
    Math.max(localDensity, LAMP_CLASS_DENSITY_FLOOR[roadClass] ?? 0) * emergencyScale
  );
}

export function lampConnectorDensityThreshold(
  localDensity: number,
  emergencyScale = 1
): number {
  if (localDensity <= 0) return 0;
  return Math.min(1, Math.max(localDensity, 0.5) * emergencyScale);
}

export function roadLampFixtureSelected(
  candidate: CachedRoadLampFixture,
  localDensity: number,
  emergencyScale = 1
): boolean {
  return candidate.selectionUnit <= lampRoadDensityThreshold(localDensity, candidate.roadClass, emergencyScale);
}

export function connectorLampFixtureSelected(
  candidate: CachedConnectorLampFixture,
  localDensity: number,
  emergencyScale = 1
): boolean {
  return candidate.selectionUnit <= lampConnectorDensityThreshold(localDensity, emergencyScale);
}

/** Stable semantic quantisation: candidate arrays change only on a real context band. */
export function lampSemanticBand(settlementIntensity: number, regionalEmission: number): number {
  return Math.round(Math.min(1, Math.max(settlementIntensity, regionalEmission)) * 8);
}

/**
 * Generate the exact deterministic fixture population without constructing any
 * Cesium object. This is cached on the semantic road tile and reused by every
 * planner pass and materialization rebuild.
 */
export function roadLampFixtureMetadata(
  tile: RoadGraphTile,
  settlementIntensity: number,
  regionalEmission: number
): RoadLampFixtureMetadata {
  const semanticBand = lampSemanticBand(settlementIntensity, regionalEmission);
  const semanticContext = semanticBand / 8;
  const road: CachedRoadLampFixture[] = [];
  for (const segment of lampPrioritisedSegments(tile.segments)) {
    const fixtures = deterministicRoadLightFixtures(segment, semanticContext, semanticContext);
    for (let fixtureIndex = 0; fixtureIndex < fixtures.length; fixtureIndex += 1) {
      const fixture = fixtures[fixtureIndex];
      if (!fixture.enabled) continue;
      road.push({
        fixture,
        roadClass: segment.roadClass,
        selectionUnit: roadStableUnit(`${segment.id}:lamp-density:${fixtureIndex}`)
      });
    }
  }

  const segmentsByConnector = new Map<string, RoadSegment[]>();
  for (const segment of tile.segments) {
    if (activeRoadFlags(segment).has("tunnel")) continue;
    for (const reference of segment.connectorRefs) {
      const connected = segmentsByConnector.get(reference.connectorId) ?? [];
      connected.push(segment);
      segmentsByConnector.set(reference.connectorId, connected);
    }
  }
  const connectors: CachedConnectorLampFixture[] = [];
  for (const connector of tile.connectors) {
    const connected = segmentsByConnector.get(connector.id) ?? [];
    const importantRoads = connected.filter((segment) =>
      ["motorway", "trunk", "primary", "secondary"].includes(segment.roadClass)
    ).length;
    if (connected.length < 3 || importantRoads < 1) continue;
    const intersectionProbability = Math.min(
      0.88,
      0.18 + importantRoads * 0.14 + semanticContext * 0.22
    );
    if (roadStableUnit(`${connector.id}:intersection-light`) > intersectionProbability) continue;
    connectors.push({
      id: connector.id,
      longitude: connector.longitude,
      latitude: connector.latitude,
      importantRoads,
      selectionUnit: roadStableUnit(`${connector.id}:lamp-density`)
    });
  }
  return { semanticBand, road, connectors };
}

export function countSelectedLampFixtures(
  metadata: RoadLampFixtureMetadata,
  localDensity: number,
  emergencyScale = 1
): LampSelectionCounts {
  let road = 0;
  let connectors = 0;
  for (const candidate of metadata.road) {
    if (roadLampFixtureSelected(candidate, localDensity, emergencyScale)) road += 1;
  }
  for (const candidate of metadata.connectors) {
    if (connectorLampFixtureSelected(candidate, localDensity, emergencyScale)) connectors += 1;
  }
  return { road, connectors };
}

export function nextLampGuardTier(
  currentTier: number,
  selectedPopulation: number,
  cap: number,
  tightenEvidence: number,
  relaxEvidence: number
): number {
  if (cap <= 0) return currentTier;
  if (selectedPopulation > cap * LAMP_GUARD_ENTER_RATIO && tightenEvidence >= LAMP_GUARD_DWELL) {
    return Math.min(LAMP_EMERGENCY_TIERS.length - 1, currentTier + 1);
  }
  if (selectedPopulation < cap * LAMP_GUARD_EXIT_RATIO && relaxEvidence >= LAMP_GUARD_RECOVER_DWELL) {
    return Math.max(0, currentTier - 1);
  }
  return currentTier;
}
