export interface RegionalCharacterSignals {
  meanAnnualTemperatureCelsius: number;
  annualPrecipitationMillimeters: number;
  elevationMeters: number;
  terrainRuggedness: number;
  populationDensityPerSquareKilometer: number;
  builtAreaFraction: number;
  nightLightIntensity: number;
  treeCoverFraction: number;
  aridLandFraction: number;
  industrialLandFraction: number;
  roadIntersectionDensity: number;
  distanceToCoastMeters: number;
  distanceToRiverMeters: number;
  sourceConfidence: number;
  portEvidence?: number;
  tankStorageEvidence?: number;
  manufacturingEvidence?: number;
  villageEvidence?: number;
  resortEvidence?: number;
  civicEvidence?: number;
  commercialEvidence?: number;
  airportEvidence?: number;
  parkEvidence?: number;
}

export type RegionalDistrict =
  | "mixed"
  | "port"
  | "tank-storage"
  | "manufacturing"
  | "village"
  | "resort"
  | "civic"
  | "commercial"
  | "airport"
  | "park";

export type RegionalMaterial =
  | "brick"
  | "stucco"
  | "concrete"
  | "stone"
  | "timber"
  | "metal"
  | "glass";
export type RegionalRoof = "flat" | "gabled" | "hipped" | "pyramidal" | "skillion";

export interface RegionalCharacterProfile {
  id: string;
  materialWeights: Readonly<Record<RegionalMaterial, number>>;
  roofWeights: Readonly<Record<RegionalRoof, number>>;
  typicalFloorRange: readonly [number, number];
  towerProbability: number;
  facadeSaturation: number;
  glazingFraction: number;
  setbackMeters: number;
  greeneryFraction: number;
  signageIntensity: number;
  floodAdaptation: number;
  density: number;
  confidence: number;
  sources: readonly string[];
  primaryDistrict: RegionalDistrict;
  districtScores: Readonly<Record<RegionalDistrict, number>>;
}

export interface RegionalCharacterSample {
  latitude: number;
  longitude: number;
  radiusMeters: number;
  signals: RegionalCharacterSignals;
  sources: readonly string[];
}

/**
 * Data-driven regional style, intentionally independent of city names and
 * national lookup tables. Tiles publish measurable signals; the classifier
 * produces continuous probabilities so borders never switch styles abruptly.
 */
export class RegionalCharacterField {
  private readonly samples = new Map<string, RegionalCharacterSample>();

  install(key: string, sample: RegionalCharacterSample): void {
    this.samples.set(key, sanitizeSignals(sample));
  }

  remove(key: string): void {
    this.samples.delete(key);
  }

  sampleAt(latitude: number, longitude: number): RegionalCharacterProfile {
    let selected: RegionalCharacterSample | undefined;
    let selectedDistance = Infinity;
    for (const sample of this.samples.values()) {
      const distance = approximateDistanceMeters(
        latitude,
        longitude,
        sample.latitude,
        sample.longitude
      );
      if (distance <= sample.radiusMeters && distance < selectedDistance) {
        selected = sample;
        selectedDistance = distance;
      }
    }
    return profileFromSignals(
      selected?.signals ?? neutralSignals(latitude),
      selected?.sources ?? ["latitude/terrain-neutral fallback"]
    );
  }

  get residentSampleCount(): number {
    return this.samples.size;
  }
}

export function profileFromSignals(
  signals: RegionalCharacterSignals,
  sources: readonly string[]
): RegionalCharacterProfile {
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const heat = clamp((signals.meanAnnualTemperatureCelsius + 5) / 35);
  const wetness = clamp(signals.annualPrecipitationMillimeters / 2_000);
  const arid = clamp(signals.aridLandFraction * 0.75 + (1 - wetness) * heat * 0.45);
  const rugged = clamp(signals.terrainRuggedness);
  const urban = clamp(
    (Math.log1p(signals.populationDensityPerSquareKilometer) / 9) * 0.45 +
      signals.builtAreaFraction * 0.35 +
      signals.nightLightIntensity * 0.2
  );
  const industrial = clamp(signals.industrialLandFraction);
  const evidence = (value?: number) => clamp(value ?? 0);
  const districtScores = {
    mixed: 0.12,
    port: evidence(signals.portEvidence) * (0.55 + industrial * 0.45),
    "tank-storage": evidence(signals.tankStorageEvidence) * (0.45 + industrial * 0.55),
    manufacturing: Math.max(evidence(signals.manufacturingEvidence), industrial * 0.72),
    village: evidence(signals.villageEvidence) * (1 - urban * 0.55),
    resort: evidence(signals.resortEvidence) * (0.5 + (1 - industrial) * 0.5),
    civic: evidence(signals.civicEvidence) * (0.55 + urban * 0.45),
    commercial: evidence(signals.commercialEvidence) * (0.5 + urban * 0.5),
    airport: evidence(signals.airportEvidence),
    park: evidence(signals.parkEvidence) * (0.6 + signals.treeCoverFraction * 0.4)
  } satisfies Record<RegionalDistrict, number>;
  const primaryDistrict = (Object.entries(districtScores) as [RegionalDistrict, number][]).sort(
    (left, right) => right[1] - left[1]
  )[0][0];
  const cold = 1 - heat;
  const floodExposure = clamp(
    (1 - Math.min(1, signals.distanceToCoastMeters / 30_000)) * 0.45 +
      (1 - Math.min(1, signals.distanceToRiverMeters / 5_000)) * 0.55
  );
  const weights = <T extends string>(values: Record<T, number>) => normalizeWeights(values);
  const materialWeights = weights<RegionalMaterial>({
    brick: 0.18 + cold * 0.24 + urban * 0.08,
    stucco: 0.15 + arid * 0.42 + heat * 0.12,
    concrete: 0.18 + urban * 0.34 + industrial * 0.18,
    stone: 0.07 + rugged * 0.35 + cold * 0.08,
    timber: 0.05 + signals.treeCoverFraction * 0.35 + cold * wetness * 0.16,
    metal: 0.06 + industrial * 0.38 + districtScores.port * 0.16 + districtScores.airport * 0.1,
    glass: 0.04 + urban * signals.nightLightIntensity * 0.32 + districtScores.commercial * 0.15
  });
  const roofWeights = weights<RegionalRoof>({
    flat: 0.2 + arid * 0.55 + urban * 0.28,
    gabled: 0.18 + cold * wetness * 0.42,
    hipped: 0.13 + heat * wetness * 0.35,
    pyramidal: 0.04 + heat * wetness * 0.12,
    skillion:
      0.05 +
      industrial * 0.22 +
      signals.treeCoverFraction * 0.08 +
      districtScores.manufacturing * 0.18 +
      districtScores.port * 0.12
  });
  const low = Math.max(1, Math.round(1 + urban * 2));
  const high = Math.max(low, Math.round(2 + urban * 12 + signals.nightLightIntensity * 10));
  return {
    id: `regional:${primaryDistrict}:${quantize(heat)}:${quantize(wetness)}:${quantize(urban)}:${quantize(rugged)}`,
    materialWeights,
    roofWeights,
    typicalFloorRange: [low, high],
    towerProbability: clamp((urban - 0.55) * 1.6 * (0.5 + signals.nightLightIntensity * 0.5)),
    facadeSaturation: clamp(0.18 + heat * 0.34 + arid * 0.14),
    glazingFraction: clamp(0.12 + urban * 0.48 + heat * 0.08),
    setbackMeters: Math.max(1.5, 11 - urban * 8 + signals.roadIntersectionDensity * 2),
    greeneryFraction: clamp(signals.treeCoverFraction * 0.7 + wetness * (1 - urban) * 0.3),
    signageIntensity: clamp(
      urban * 0.48 +
        industrial * 0.1 +
        districtScores.commercial * 0.4 +
        districtScores.resort * 0.18
    ),
    floodAdaptation: floodExposure * clamp(wetness + 0.2),
    density: urban,
    confidence: clamp(signals.sourceConfidence),
    sources: [...sources],
    primaryDistrict,
    districtScores
  };
}

function neutralSignals(latitude: number): RegionalCharacterSignals {
  const cold = Math.min(1, Math.abs(latitude) / 70);
  return {
    meanAnnualTemperatureCelsius: 25 - cold * 25,
    annualPrecipitationMillimeters: 850,
    elevationMeters: 100,
    terrainRuggedness: 0.15,
    populationDensityPerSquareKilometer: 180,
    builtAreaFraction: 0.18,
    nightLightIntensity: 0.15,
    treeCoverFraction: 0.25,
    aridLandFraction: 0.15,
    industrialLandFraction: 0.06,
    roadIntersectionDensity: 0.2,
    distanceToCoastMeters: 100_000,
    distanceToRiverMeters: 25_000,
    sourceConfidence: 0.18
  };
}

function sanitizeSignals(sample: RegionalCharacterSample): RegionalCharacterSample {
  const finite = (value: number, fallback = 0) => (Number.isFinite(value) ? value : fallback);
  return {
    ...sample,
    latitude: finite(sample.latitude),
    longitude: finite(sample.longitude),
    radiusMeters: Math.max(0, finite(sample.radiusMeters)),
    signals: Object.fromEntries(
      Object.entries(sample.signals).map(([key, value]) => [key, finite(value)])
    ) as unknown as RegionalCharacterSignals
  };
}

function normalizeWeights<T extends string>(values: Record<T, number>): Record<T, number> {
  const total = Object.values<number>(values).reduce((sum, value) => sum + Math.max(0, value), 0);
  return Object.fromEntries(
    Object.entries<number>(values).map(([key, value]) => [
      key,
      Math.max(0, value) / Math.max(0.0001, total)
    ])
  ) as Record<T, number>;
}

function approximateDistanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const midLatitude = ((aLat + bLat) * 0.5 * Math.PI) / 180;
  return Math.hypot((aLat - bLat) * 111_132, (aLon - bLon) * 111_320 * Math.cos(midLatitude));
}

function quantize(value: number): number {
  return Math.round(value * 8);
}
