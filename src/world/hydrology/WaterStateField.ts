import { HydroGraph } from "./HydroGraph";

export type WaterKind = "ocean" | "river" | "lake" | "reservoir" | "wetland" | "seasonal" | "none";
export type WaterSource =
  | "semantic"
  | "hydrolakes"
  | "hydrorivers"
  | "jrc-gsw"
  | "dem"
  | "cesium-mask"
  | "none";

export interface WaterStateSample {
  wet: boolean;
  kind: WaterKind;
  surfaceElevationMeters: number;
  depthMeters: number;
  widthMeters: number;
  flowDirectionRadians: number;
  flowSpeedMetersPerSecond: number;
  persistence: number;
  confidence: number;
  source: WaterSource;
  waterIdentity?: string;
  riverReachId?: string;
  riverOrder?: number;
  dischargeCubicMetersPerSecond?: number;
  lakeId?: string;
  saltFreshContext?: "fresh" | "salt" | "unknown";
}

export type WaterStateSampler = (latitude: number, longitude: number) => WaterStateSample | null;

const SOURCE_PRIORITY: Readonly<Record<WaterSource, number>> = {
  semantic: 6,
  hydrolakes: 5,
  hydrorivers: 4,
  "jrc-gsw": 3,
  dem: 2,
  "cesium-mask": 1,
  none: 0
};

/**
 * Synchronous gameplay field with explicit provenance. Authoritative semantic
 * water wins, JRC establishes observed extent, DEM refines channels/levels,
 * and the Cesium globe mask is only the final ocean/land safety net.
 */
export class WaterStateField {
  private readonly samplers = new Map<WaterSource, WaterStateSampler>();

  constructor(readonly hydroGraph = new HydroGraph()) {}

  setSampler(source: Exclude<WaterSource, "none">, sampler?: WaterStateSampler): void {
    if (sampler) this.samplers.set(source, sampler);
    else this.samplers.delete(source);
  }

  sampleAt(latitude: number, longitude: number): WaterStateSample {
    let selected: WaterStateSample | null = null;
    for (const [source, sampler] of this.samplers) {
      const sample = sampler(latitude, longitude);
      if (!sample) continue;
      const candidate = sanitizeSample(sample, source);
      if (
        !selected ||
        SOURCE_PRIORITY[candidate.source] > SOURCE_PRIORITY[selected.source] ||
        (SOURCE_PRIORITY[candidate.source] === SOURCE_PRIORITY[selected.source] &&
          candidate.confidence > selected.confidence)
      ) {
        selected = candidate;
      }
    }

    const reach = this.hydroGraph.nearest(
      latitude,
      longitude,
      selected?.widthMeters ? Math.max(80, selected.widthMeters * 1.5) : 500
    );
    if (reach) {
      const width =
        reach.reach.widthMeters ??
        widthFromDischarge(reach.reach.dischargeCubicMetersPerSecond, reach.reach.streamOrder);
      const graphSample: WaterStateSample = {
        wet: reach.distanceMeters <= width * 0.75,
        kind: "river",
        surfaceElevationMeters: selected?.surfaceElevationMeters ?? 0,
        depthMeters: selected?.depthMeters ?? Math.max(0.4, width * 0.035),
        widthMeters: width,
        flowDirectionRadians: reach.flowDirectionRadians,
        flowSpeedMetersPerSecond: flowFromDischarge(
          reach.reach.dischargeCubicMetersPerSecond,
          width
        ),
        persistence: selected?.persistence ?? 0.9,
        confidence: Math.max(selected?.confidence ?? 0, 0.82),
        source: "hydrorivers",
        waterIdentity: reach.reach.id,
        riverReachId: reach.reach.id,
        riverOrder: reach.reach.streamOrder,
        dischargeCubicMetersPerSecond: reach.reach.dischargeCubicMetersPerSecond,
        saltFreshContext: "fresh"
      };
      // Overture owns precise local extent. When it describes the same river,
      // enrich that geometry with HydroRIVERS topology/flow without replacing
      // its identity or provenance. HydroLAKES likewise remains authoritative.
      if (selected?.source === "semantic" && selected.kind === "river") {
        selected = {
          ...selected,
          widthMeters: selected.widthMeters || width,
          flowDirectionRadians: reach.flowDirectionRadians,
          flowSpeedMetersPerSecond: graphSample.flowSpeedMetersPerSecond,
          riverReachId: reach.reach.id,
          riverOrder: reach.reach.streamOrder,
          dischargeCubicMetersPerSecond: reach.reach.dischargeCubicMetersPerSecond
        };
      } else if (
        (!selected || SOURCE_PRIORITY[selected.source] < SOURCE_PRIORITY.hydrorivers) &&
        (graphSample.wet || !selected)
      ) {
        selected = graphSample;
      }
    }

    return selected ?? drySample();
  }
}

export function drySample(): WaterStateSample {
  return {
    wet: false,
    kind: "none",
    surfaceElevationMeters: 0,
    depthMeters: 0,
    widthMeters: 0,
    flowDirectionRadians: 0,
    flowSpeedMetersPerSecond: 0,
    persistence: 0,
    confidence: 0,
    source: "none"
  };
}

function sanitizeSample(sample: WaterStateSample, source: WaterSource): WaterStateSample {
  const finite = (value: number, fallback = 0) => (Number.isFinite(value) ? value : fallback);
  return {
    ...sample,
    source,
    wet: Boolean(sample.wet),
    surfaceElevationMeters: finite(sample.surfaceElevationMeters),
    depthMeters: Math.max(0, finite(sample.depthMeters)),
    widthMeters: Math.max(0, finite(sample.widthMeters)),
    flowDirectionRadians: finite(sample.flowDirectionRadians),
    flowSpeedMetersPerSecond: Math.max(0, finite(sample.flowSpeedMetersPerSecond)),
    persistence: Math.max(0, Math.min(1, finite(sample.persistence))),
    confidence: Math.max(0, Math.min(1, finite(sample.confidence)))
  };
}

export function widthFromDischarge(discharge?: number, streamOrder?: number): number {
  if (Number.isFinite(discharge) && discharge! > 0) {
    return Math.max(2, Math.min(8_000, 4.8 * Math.pow(discharge!, 0.45)));
  }
  return Math.max(2, Math.min(1_000, 2.5 * Math.pow(1.85, Math.max(1, streamOrder ?? 1))));
}

function flowFromDischarge(discharge: number | undefined, width: number): number {
  if (!Number.isFinite(discharge) || discharge! <= 0) return 0.65;
  const estimatedDepth = Math.max(0.5, width * 0.035);
  return Math.max(0.1, Math.min(4.5, discharge! / (width * estimatedDepth)));
}
