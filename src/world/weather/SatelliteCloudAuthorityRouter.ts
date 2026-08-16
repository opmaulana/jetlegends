import {
  edgeWeight,
  type LiveEnvironmentManifestProvider,
  type LiveWeatherRegion
} from "../live/LiveEnvironmentManifest";
import {
  type CloudObservation,
  type CloudObservationField,
  type CloudPhase
} from "./CloudObservationField";

export type CloudAuthorityMode = "physical-satellite" | "blended-transition" | "nwp-fallback";

export interface CloudAuthoritySourceWeight {
  source: string;
  provider: string;
  satellite: string;
  validTime: string;
  ageHours: number;
  confidence: number;
  weight: number;
}

export interface CloudAuthoritySelection {
  observation: CloudObservation | null;
  mode: CloudAuthorityMode;
  sources: readonly CloudAuthoritySourceWeight[];
  transitionWeight: number;
  fallbackReason: string | null;
}

interface WeightedObservation {
  observation: CloudObservation;
  weight: number;
  ageHours: number;
  region?: LiveWeatherRegion;
}

const PHYSICAL_DECAY_HOURS = 2.5;
const MAXIMUM_PHYSICAL_AGE_HOURS = 12;

/** One age/quality/footprint authority decision for every cloud consumer. */
export class SatelliteCloudAuthorityRouter {
  private lastSelection: CloudAuthoritySelection = {
    observation: null,
    mode: "nwp-fallback",
    sources: [],
    transitionWeight: 0,
    fallbackReason: "no physical observation loaded"
  };

  constructor(private readonly manifest?: LiveEnvironmentManifestProvider) {}

  route(
    field: CloudObservationField,
    latitude: number,
    longitude: number,
    now = Date.now(),
    recordTelemetry = true
  ): CloudAuthoritySelection {
    const regions = this.manifest?.index?.weatherAt(latitude, longitude) ?? [];
    const candidates = field
      .sampleCandidatesAt(latitude, longitude, now)
      .map((observation) => this.weight(observation, regions, latitude, longitude, now))
      .filter((candidate): candidate is WeightedObservation => candidate !== null)
      .sort((left, right) => right.weight - left.weight)
      .slice(0, 3);

    if (!candidates.length || candidates[0].weight < 0.04) {
      const selection: CloudAuthoritySelection = {
        observation: null,
        mode: "nwp-fallback",
        sources: candidates.map(sourceTelemetry),
        transitionWeight: 0,
        fallbackReason: candidates.length
          ? "physical observation too old or low-confidence"
          : "outside loaded physical satellite coverage"
      };
      if (recordTelemetry) this.lastSelection = selection;
      return selection;
    }

    const strongest = candidates[0];
    const overlap = candidates.filter(
      (candidate) =>
        candidate.weight >= strongest.weight * 0.16 &&
        Math.abs(candidate.ageHours - strongest.ageHours) <= 3
    );
    const observation =
      overlap.length > 1 ? blendObservations(overlap, latitude, longitude) : strongest.observation;
    const total = overlap.reduce((sum, candidate) => sum + candidate.weight, 0);
    const selection: CloudAuthoritySelection = {
      observation,
      mode: overlap.length > 1 ? "blended-transition" : "physical-satellite",
      sources: candidates.map(sourceTelemetry),
      transitionWeight: overlap.length > 1 && total > 0 ? 1 - strongest.weight / total : 0,
      fallbackReason: null
    };
    if (recordTelemetry) this.lastSelection = selection;
    return selection;
  }

  sample(
    field: CloudObservationField,
    latitude: number,
    longitude: number,
    now = Date.now()
  ): CloudObservation | null {
    return this.route(field, latitude, longitude, now, false).observation;
  }

  get telemetry(): CloudAuthoritySelection {
    return this.lastSelection;
  }

  private weight(
    observation: CloudObservation,
    regions: readonly LiveWeatherRegion[],
    latitude: number,
    longitude: number,
    now: number
  ): WeightedObservation | null {
    const observedMilliseconds = Date.parse(observation.observedAt);
    if (!Number.isFinite(observedMilliseconds)) return null;
    const ageHours = Math.max(0, now - observedMilliseconds) / 3_600_000;
    if (ageHours > MAXIMUM_PHYSICAL_AGE_HOURS) return null;
    const region = regions.find((candidate) => matchesRegion(candidate, observation));
    const geographicWeight = region
      ? edgeWeight(
          region.bbox,
          latitude,
          longitude,
          region.featherDegrees ?? Math.max(0.75, region.resolutionDegrees * 3)
        )
      : 1;
    const ageWeight = Math.exp(-ageHours / PHYSICAL_DECAY_HOURS);
    const completeness = observationCompleteness(observation);
    // Once a deployment manifest is authoritative, a grid removed by a newer
    // revision must not remain physically authoritative merely because the
    // bounded field has not evicted it yet. It may stay resident as last-valid
    // data during a refresh, but only a current manifest footprint can select it.
    if (this.manifest?.index && !region) return null;
    return {
      observation,
      region,
      ageHours,
      weight:
        Math.max(0, Math.min(1, observation.confidence)) *
        ageWeight *
        completeness *
        geographicWeight *
        (region?.confidence ?? 1)
    };
  }
}

function matchesRegion(region: LiveWeatherRegion, observation: CloudObservation): boolean {
  const values = [observation.provider, observation.satellite, observation.source]
    .filter(Boolean)
    .map((value) => value!.toLowerCase());
  return [region.provider, region.satellite]
    .map((value) => value.toLowerCase())
    .some((value) =>
      values.some((candidate) => candidate.includes(value) || value.includes(candidate))
    );
}

function sourceTelemetry(candidate: WeightedObservation): CloudAuthoritySourceWeight {
  return {
    source: candidate.observation.source,
    provider: candidate.observation.provider ?? candidate.region?.provider ?? "unknown",
    satellite: candidate.observation.satellite ?? candidate.region?.satellite ?? "unknown",
    validTime: candidate.observation.observedAt,
    ageHours: candidate.ageHours,
    confidence: candidate.observation.confidence,
    weight: candidate.weight
  };
}

function blendObservations(
  candidates: readonly WeightedObservation[],
  latitude: number,
  longitude: number
): CloudObservation {
  const strongest = candidates[0].observation;
  const scalar = (read: (observation: CloudObservation) => number | undefined) => {
    const values = candidates.filter((candidate) => Number.isFinite(read(candidate.observation)));
    const total = values.reduce((sum, candidate) => sum + candidate.weight, 0);
    return total
      ? values.reduce(
          (sum, candidate) => sum + read(candidate.observation)! * candidate.weight,
          0
        ) / total
      : undefined;
  };
  const result: CloudObservation = {
    ...strongest,
    latitude,
    longitude,
    observedAt: candidates
      .map((candidate) => candidate.observation.observedAt)
      .sort((left, right) => Date.parse(right) - Date.parse(left))[0],
    lowCoverage: scalar((observation) => observation.lowCoverage) ?? 0,
    midCoverage: scalar((observation) => observation.midCoverage) ?? 0,
    highCoverage: scalar((observation) => observation.highCoverage) ?? 0,
    opticalThickness: scalar((observation) => observation.opticalThickness) ?? 0,
    confidence: Math.max(0, Math.min(1, scalar((observation) => observation.confidence) ?? 0)),
    source: candidates.map((candidate) => candidate.observation.source).join(" + "),
    provider: candidates
      .map((candidate) => candidate.observation.provider ?? candidate.region?.provider)
      .filter(Boolean)
      .join(" + "),
    satellite: candidates
      .map((candidate) => candidate.observation.satellite ?? candidate.region?.satellite)
      .filter(Boolean)
      .join(" + "),
    phase: dominantPhase(candidates)
  };
  for (const property of [
    "cloudTopHeightMetersMSL",
    "cloudTopPressureHectopascals",
    "cloudTopTemperatureKelvin",
    "cloudBaseHeightMetersMSL",
    "particleRadiusMicrometers",
    "motionEastMetersPerSecond",
    "motionNorthMetersPerSecond",
    "horizontalResolutionMeters"
  ] as const) {
    const value = scalar((observation) => observation[property]);
    if (value !== undefined) result[property] = value;
    else delete result[property];
  }
  return result;
}

function dominantPhase(candidates: readonly WeightedObservation[]): CloudPhase | undefined {
  return candidates
    .filter((candidate) => candidate.observation.phase)
    .sort((left, right) => right.weight - left.weight)[0]?.observation.phase;
}

function observationCompleteness(observation: CloudObservation): number {
  if (observation.observedFields?.length) {
    const physical = [
      "cloud-mask",
      "cloud-top-height",
      "cloud-top-temperature",
      "cloud-top-pressure",
      "cloud-phase",
      "cloud-optical-depth"
    ];
    const observed = physical.filter((field) => observation.observedFields!.includes(field)).length;
    return 0.55 + (observed / physical.length) * 0.45;
  }
  const observed = [
    observation.cloudTopHeightMetersMSL,
    observation.cloudTopTemperatureKelvin,
    observation.cloudTopPressureHectopascals,
    observation.phase,
    observation.opticalThickness
  ].filter((value) => value !== undefined).length;
  return 0.55 + (observed / 5) * 0.45;
}
