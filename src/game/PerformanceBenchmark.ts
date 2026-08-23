import type { FrameBudgetState, FrameRateTarget } from "./AdaptiveQuality";
import type { QualityPreset } from "./store";

export const PERFORMANCE_CPU_STAGES = [
  "input",
  "atmosphere",
  "flight",
  "governorInputs",
  "governor",
  "renderScale",
  "hud",
  "cesiumPrepare",
  "cesiumRender",
  "threeRender",
  "telemetry"
] as const;
export type PerformanceCpuStage = (typeof PERFORMANCE_CPU_STAGES)[number];

export interface PerformanceStageSummary {
  medianMs: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

/** Monotonic lifecycle counters sampled once per captured frame. */
export type PerformanceChurnCounters = Record<string, number>;

export interface PerformanceLongFrameDistribution {
  over16_67Ms: number;
  over25Ms: number;
  over50Ms: number;
  over100Ms: number;
}

export interface PerformanceChurnWindow {
  startFrameIndex: number;
  endFrameIndex: number;
  startElapsedSeconds: number;
  endElapsedSeconds: number;
  durationSeconds: number;
  startRouteDistanceMeters: number | null;
  endRouteDistanceMeters: number | null;
  routeRegions: string[];
  frameCount: number;
  churnDeltas: PerformanceChurnCounters;
  churnRatesPerSecond: PerformanceChurnCounters;
}

export interface PerformanceRouteRegionSummary {
  sampleFrames: number;
  durationSeconds: number;
  startRouteDistanceMeters: number;
  endRouteDistanceMeters: number;
  medianFps: number;
  onePercentLowFps: number;
  p50FrameMs: number;
  p95FrameMs: number;
  p99FrameMs: number;
  cpuMedianMs: number;
  cpuP95Ms: number;
  gpuMedianMs: number | null;
  gpuP95Ms: number | null;
  longFrameDistribution: PerformanceLongFrameDistribution;
  churnDeltas: PerformanceChurnCounters;
  churnRatesPerSecond: PerformanceChurnCounters;
}

export interface PerformanceLongFrame {
  frameIndex: number;
  elapsedSeconds: number;
  routeDistanceMeters: number | null;
  routeRegion: string | null;
  frameMs: number;
  cpuMs: number;
  gpuMs: number | null;
  cesiumGpuMs: number | null;
  threeGpuMs: number | null;
  dominantStage: PerformanceCpuStage | "unattributed";
  dominantStageMs: number;
  jsHeapDeltaBytes: number | null;
  churnCounters: PerformanceChurnCounters;
  churnDeltas: PerformanceChurnCounters;
  stages: Partial<Record<PerformanceCpuStage, number>>;
  civilizationStages?: Record<string, number>;
}

export interface PerformanceBenchmarkFrame {
  /** Driver-supplied route frame index. Falls back to the capture array index. */
  frameIndex?: number;
  /** Distance travelled along the deterministic benchmark route. */
  routeDistanceMeters?: number;
  /** Stable route segment label, for example `egll`, `london`, or `channel`. */
  routeRegion?: string;
  /** Monotonic cumulative counters; the summarizer derives reset-safe deltas. */
  churnCounters?: PerformanceChurnCounters;
  frameMs: number;
  /** Same performance timeline as Long Tasks entries; diagnostic builds only. */
  completedAtMs?: number;
  cpuMs: number;
  cesiumGpuMs?: number | null;
  threeGpuMs?: number | null;
  /** Max of independent context timers; not a serial sum or wall GPU time. */
  gpuMs: number | null;
  drawCalls: number;
  triangles: number;
  roadVertices: number;
  roadTriangles: number;
  roadLightInstances?: number;
  cesiumCommands?: number;
  cesiumPrimitives?: number;
  candidateLampFixtures?: number;
  selectedLampFixtures?: number;
  materializedLampBillboards?: number;
  visibleLampBillboards?: number;
  connectorLampCandidates?: number;
  connectorLampSelected?: number;
  connectorLampMaterialized?: number;
  lampCollections?: number;
  destroyedLampCollections?: number;
  sceneLampPrimitiveOwners?: number;
  materializedLampTiles?: number;
  visibleRoadGlowSegments?: number;
  roadGlowVertices?: number;
  roadGlowPrimitives?: number;
  roadCheapCorridorCollections?: number;
  roadSurfacePrimitives?: number;
  roadShoulderPrimitives?: number;
  roadMarkingPrimitives?: number;
  roadBridgeCollections?: number;
  roadConnectorJunctions?: number;
  trafficStreams?: number;
  trafficCollections?: number;
  trafficInstances?: number;
  buildingActiveTiles?: number;
  buildingActiveBuildings?: number;
  buildingMassingChunks?: number;
  buildingMassingBuildings?: number;
  buildingStructuralChunks?: number;
  buildingStructuralBuildings?: number;
  buildingFullChunks?: number;
  buildingFullBuildings?: number;
  obstructionLights?: number;
  roadFetchMaxMs?: number;
  roadDecodeMaxMs?: number;
  roadActivationMaxMs?: number;
  buildingFetchMaxMs?: number;
  buildingDecodeMaxMs?: number;
  buildingActivationMaxMs?: number;
  buildingWorkerMaxMs?: number;
  buildingUploadMaxMs?: number;
  buildingVertices: number;
  streamingQueue: number;
  roadRebuildQueue: number;
  lampPhysicalPlanChanges: number;
  lampDensityChanges: number;
  lampTileAdmissions: number;
  lampTileRemovals: number;
  lampEmergencyTierChanges: number;
  lampGuardTier: number;
  jsHeapBytes: number | null;
  jsHeapDeltaBytes?: number | null;
  cpuStages?: Partial<Record<PerformanceCpuStage, number>>;
  civilizationStages?: Record<string, number>;
  terrainSse: number;
  osmBuildingSse: number;
  proceduralBuildings: number;
  irregularBuildings: number;
  premiumMatchedIdentities: number;
  premiumPendingRepresentations: number;
  proceduralRecoveryRepresentations: number;
  frameBudget: FrameBudgetState;
}

export interface PerformanceBenchmarkResult {
  benchmark: string;
  quality: QualityPreset;
  target: FrameRateTarget;
  targetFps: number;
  sampleFrames: number;
  sampleDurationSeconds: number;
  routeStartDistanceMeters: number | null;
  routeEndDistanceMeters: number | null;
  routeDistanceTravelledMeters: number | null;
  actualRouteSpeedKts: number | null;
  routeRegions: string[];
  medianFps: number;
  averageFps: number;
  onePercentLowFps: number;
  pointOnePercentLowFps: number;
  p50FrameMs: number;
  p95FrameMs: number;
  p99FrameMs: number;
  maxFrameMs: number;
  longFrames: number;
  longFrameDistribution: PerformanceLongFrameDistribution;
  cpuMedianMs: number;
  cpuP95Ms: number;
  cpuP99Ms: number;
  cesiumRenderP50Ms: number;
  cesiumRenderP95Ms: number;
  gpuMedianMs: number | null;
  gpuP95Ms: number | null;
  gpuP99Ms: number | null;
  gpuSampleFrames: number;
  gpuSampleCoverage: number;
  cesiumGpuMedianMs: number | null;
  cesiumGpuP95Ms: number | null;
  threeGpuMedianMs: number | null;
  threeGpuP95Ms: number | null;
  gpuTimingModel: "concurrent-context-max";
  drawCalls: number;
  triangles: number;
  roadVertices: number;
  roadTriangles: number;
  roadLightInstances: number;
  cesiumCommands: number;
  cesiumPrimitives: number;
  candidateLampFixtures: number;
  selectedLampFixtures: number;
  materializedLampBillboards: number;
  visibleLampBillboards: number;
  connectorLampCandidates: number;
  connectorLampSelected: number;
  connectorLampMaterialized: number;
  lampCollections: number;
  destroyedLampCollections: number;
  sceneLampPrimitiveOwners: number;
  materializedLampTiles: number;
  visibleRoadGlowSegments: number;
  roadGlowVertices: number;
  roadGlowPrimitives: number;
  roadCheapCorridorCollections: number;
  roadSurfacePrimitives: number;
  roadShoulderPrimitives: number;
  roadMarkingPrimitives: number;
  roadBridgeCollections: number;
  roadConnectorJunctions: number;
  trafficStreams: number;
  trafficCollections: number;
  trafficInstances: number;
  buildingActiveTiles: number;
  buildingActiveBuildings: number;
  buildingMassingChunks: number;
  buildingMassingBuildings: number;
  buildingStructuralChunks: number;
  buildingStructuralBuildings: number;
  buildingFullChunks: number;
  buildingFullBuildings: number;
  obstructionLights: number;
  roadFetchMaxMs: number;
  roadDecodeMaxMs: number;
  roadActivationMaxMs: number;
  buildingFetchMaxMs: number;
  buildingDecodeMaxMs: number;
  buildingActivationMaxMs: number;
  buildingWorkerMaxMs: number;
  buildingUploadMaxMs: number;
  buildingVertices: number;
  maximumStreamingQueue: number;
  roadRebuildQueueNonZeroSamples: number;
  maximumRoadRebuildQueue: number;
  lampPhysicalPlanChangeDelta: number;
  lampDensityChangeDelta: number;
  lampTileAdmissionDelta: number;
  lampTileRemovalDelta: number;
  lampEmergencyTierChangeDelta: number;
  lampGuardTierChangesObserved: number;
  medianJsHeapBytes: number | null;
  heapGrowthP95Bytes: number | null;
  inferredGcFrames: number;
  cpuStageSummary: Record<PerformanceCpuStage, PerformanceStageSummary>;
  civilizationStageSummary: Record<string, PerformanceStageSummary>;
  longFrameAttribution: PerformanceLongFrame[];
  churnWindows: PerformanceChurnWindow[];
  routeRegionSummary: Record<string, PerformanceRouteRegionSummary>;
  averageGovernorLevel: number;
  averageResolutionScale: number;
  averageRoadDetail: number;
  averageRoadLightDensity: number;
  averageBuildingDetail: number;
  averageWindowDetail: number;
  averageTerrainSse: number;
  averageOsmBuildingSse: number;
  proceduralBuildings: number;
  irregularBuildings: number;
  premiumMatchedIdentities: number;
  maximumPremiumPending: number;
  maximumProceduralRecovery: number;
  unsustainable: boolean;
}

function percentile(values: readonly number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))];
}

function average(values: readonly number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

/** Reciprocal mean frame time of the slowest fraction of samples. */
function lowFps(frameTimes: readonly number[], fraction: number): number {
  if (!frameTimes.length) return 0;
  const count = Math.max(1, Math.ceil(frameTimes.length * fraction));
  const slowest = [...frameTimes].sort((a, b) => b - a).slice(0, count);
  const meanFrameMs = average(slowest);
  return meanFrameMs > 0 ? 1000 / meanFrameMs : 0;
}

function summarizeStage(values: readonly number[]): PerformanceStageSummary {
  return {
    medianMs: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(0, ...values)
  };
}

interface AnalyzedPerformanceFrame {
  frame: PerformanceBenchmarkFrame;
  frameIndex: number;
  startElapsedSeconds: number;
  elapsedSeconds: number;
  routeDistanceMeters: number | null;
  routeRegion: string | null;
  churnCounters: PerformanceChurnCounters;
  churnDeltas: PerformanceChurnCounters;
}

function normalizeChurnCounters(
  counters: PerformanceChurnCounters | undefined
): PerformanceChurnCounters {
  return Object.fromEntries(
    Object.entries(counters ?? {}).filter((entry): entry is [string, number] =>
      Number.isFinite(entry[1])
    )
  );
}

function analyzePerformanceFrames(
  frames: readonly PerformanceBenchmarkFrame[],
  initialChurnCounters?: PerformanceChurnCounters
): AnalyzedPerformanceFrame[] {
  const previousCounters = new Map(Object.entries(normalizeChurnCounters(initialChurnCounters)));
  let elapsedSeconds = 0;

  return frames.map((frame, captureIndex) => {
    const startElapsedSeconds = elapsedSeconds;
    elapsedSeconds += Number.isFinite(frame.frameMs) ? Math.max(0, frame.frameMs) / 1000 : 0;

    const churnCounters = normalizeChurnCounters(frame.churnCounters);
    const churnDeltas = new Map<string, number>();
    for (const [counter, value] of Object.entries(churnCounters)) {
      const previous = previousCounters.get(counter);
      // A counter's first observation establishes its baseline. A decrease establishes a
      // new baseline after a reset rather than reporting false negative lifecycle work.
      if (previous !== undefined && value >= previous && value !== previous) {
        churnDeltas.set(counter, value - previous);
      }
      previousCounters.set(counter, value);
    }

    const requestedFrameIndex = frame.frameIndex;
    const frameIndex =
      requestedFrameIndex !== undefined && Number.isFinite(requestedFrameIndex)
        ? Math.trunc(requestedFrameIndex)
        : captureIndex;
    const routeDistanceMeters = Number.isFinite(frame.routeDistanceMeters)
      ? (frame.routeDistanceMeters as number)
      : null;
    const routeRegion = frame.routeRegion?.trim() || null;

    return {
      frame,
      frameIndex,
      startElapsedSeconds,
      elapsedSeconds,
      routeDistanceMeters,
      routeRegion,
      churnCounters,
      churnDeltas: Object.fromEntries(churnDeltas)
    };
  });
}

function summarizeChurnWindows(
  analyzedFrames: readonly AnalyzedPerformanceFrame[]
): PerformanceChurnWindow[] {
  const windows: PerformanceChurnWindow[] = [];
  let startElapsedSeconds = 0;
  let startFrameIndex = 0;
  let endFrameIndex = 0;
  let startRouteDistanceMeters: number | null = null;
  let endRouteDistanceMeters: number | null = null;
  let frameCount = 0;
  let routeRegions = new Set<string>();
  let churnDeltas = new Map<string, number>();

  const finishWindow = (endElapsedSeconds: number) => {
    if (frameCount === 0) return;
    const durationSeconds = Math.max(0, endElapsedSeconds - startElapsedSeconds);
    const deltaEntries = [...churnDeltas];
    windows.push({
      startFrameIndex,
      endFrameIndex,
      startElapsedSeconds,
      endElapsedSeconds,
      durationSeconds,
      startRouteDistanceMeters,
      endRouteDistanceMeters,
      routeRegions: [...routeRegions],
      frameCount,
      churnDeltas: Object.fromEntries(deltaEntries),
      churnRatesPerSecond: Object.fromEntries(
        deltaEntries.map(([counter, delta]) => [
          counter,
          durationSeconds > 0 ? delta / durationSeconds : 0
        ])
      )
    });
    startElapsedSeconds = endElapsedSeconds;
    startRouteDistanceMeters = null;
    endRouteDistanceMeters = null;
    frameCount = 0;
    routeRegions = new Set<string>();
    churnDeltas = new Map<string, number>();
  };

  for (const analyzed of analyzedFrames) {
    if (frameCount === 0) {
      startFrameIndex = analyzed.frameIndex;
      // Preserve continuity after a completed window, including a zero-duration frame.
      startElapsedSeconds = Math.max(startElapsedSeconds, analyzed.startElapsedSeconds);
    }
    endFrameIndex = analyzed.frameIndex;
    frameCount += 1;
    if (analyzed.routeDistanceMeters !== null) {
      startRouteDistanceMeters ??= analyzed.routeDistanceMeters;
      endRouteDistanceMeters = analyzed.routeDistanceMeters;
    }
    if (analyzed.routeRegion !== null) routeRegions.add(analyzed.routeRegion);
    for (const [counter, delta] of Object.entries(analyzed.churnDeltas)) {
      churnDeltas.set(counter, (churnDeltas.get(counter) ?? 0) + delta);
    }

    // Keep counter deltas on whole frames. Normal windows therefore land just over one
    // second; a multi-second main-thread stall remains one honest, longer observed window.
    if (analyzed.elapsedSeconds - startElapsedSeconds >= 1) {
      finishWindow(analyzed.elapsedSeconds);
    }
  }

  finishWindow(analyzedFrames.at(-1)?.elapsedSeconds ?? startElapsedSeconds);
  return windows;
}

function summarizeRouteRegions(
  analyzedFrames: readonly AnalyzedPerformanceFrame[]
): Record<string, PerformanceRouteRegionSummary> {
  const grouped = new Map<string, AnalyzedPerformanceFrame[]>();
  for (const analyzed of analyzedFrames) {
    if (analyzed.routeRegion === null) continue;
    const frames = grouped.get(analyzed.routeRegion) ?? [];
    frames.push(analyzed);
    grouped.set(analyzed.routeRegion, frames);
  }

  return Object.fromEntries(
    [...grouped.entries()].map(([region, analyzed]) => {
      const frames = analyzed.map((entry) => entry.frame);
      const frameTimes = frames.map((frame) => frame.frameMs);
      const cpuTimes = frames.map((frame) => frame.cpuMs);
      const gpuTimes = frames
        .map((frame) => frame.gpuMs)
        .filter((value): value is number => value !== null && value > 0);
      const durationSeconds = frameTimes.reduce((sum, value) => sum + Math.max(0, value), 0) / 1000;
      const distances = analyzed
        .map((entry) => entry.routeDistanceMeters)
        .filter((value): value is number => value !== null);
      const churnDeltas = new Map<string, number>();
      for (const entry of analyzed) {
        for (const [counter, delta] of Object.entries(entry.churnDeltas)) {
          churnDeltas.set(counter, (churnDeltas.get(counter) ?? 0) + delta);
        }
      }
      const deltaEntries = [...churnDeltas];
      const summary: PerformanceRouteRegionSummary = {
        sampleFrames: frames.length,
        durationSeconds,
        startRouteDistanceMeters: distances[0] ?? 0,
        endRouteDistanceMeters: distances.at(-1) ?? 0,
        medianFps: percentile(frameTimes, 0.5) > 0 ? 1000 / percentile(frameTimes, 0.5) : 0,
        onePercentLowFps: lowFps(frameTimes, 0.01),
        p50FrameMs: percentile(frameTimes, 0.5),
        p95FrameMs: percentile(frameTimes, 0.95),
        p99FrameMs: percentile(frameTimes, 0.99),
        cpuMedianMs: percentile(cpuTimes, 0.5),
        cpuP95Ms: percentile(cpuTimes, 0.95),
        gpuMedianMs: gpuTimes.length ? percentile(gpuTimes, 0.5) : null,
        gpuP95Ms: gpuTimes.length ? percentile(gpuTimes, 0.95) : null,
        longFrameDistribution: {
          over16_67Ms: frameTimes.filter((value) => value > 16.67).length,
          over25Ms: frameTimes.filter((value) => value > 25).length,
          over50Ms: frameTimes.filter((value) => value > 50).length,
          over100Ms: frameTimes.filter((value) => value > 100).length
        },
        churnDeltas: Object.fromEntries(deltaEntries),
        churnRatesPerSecond: Object.fromEntries(
          deltaEntries.map(([counter, delta]) => [
            counter,
            durationSeconds > 0 ? delta / durationSeconds : 0
          ])
        )
      };
      return [region, summary];
    })
  );
}

/** Deterministic steady-state capture. Warmup frames are excluded by the caller. */
export function summarizePerformanceBenchmark(
  benchmark: string,
  quality: QualityPreset,
  target: FrameRateTarget,
  frames: readonly PerformanceBenchmarkFrame[],
  initialChurnCounters?: PerformanceChurnCounters
): PerformanceBenchmarkResult {
  const analyzedFrames = analyzePerformanceFrames(frames, initialChurnCounters);
  const frameTimes = frames.map((frame) => frame.frameMs);
  const cpuTimes = frames.map((frame) => frame.cpuMs);
  const gpuTimes = frames
    .map((frame) => frame.gpuMs)
    .filter((value): value is number => value !== null && value > 0);
  const cesiumGpuTimes = frames
    .map((frame) => frame.cesiumGpuMs)
    .filter((value): value is number => value != null && value > 0);
  const threeGpuTimes = frames
    .map((frame) => frame.threeGpuMs)
    .filter((value): value is number => value != null && value > 0);
  const fpsForFrame = (frameMs: number) => (frameMs > 0 ? 1000 / frameMs : 0);
  const budgets = frames.map((frame) => frame.frameBudget.budget);
  const heapBytes = frames
    .map((frame) => frame.jsHeapBytes)
    .filter((value): value is number => value !== null && value > 0);
  const heapDeltas = frames
    .map((frame) => frame.jsHeapDeltaBytes)
    .filter((value): value is number => value != null && Number.isFinite(value));
  const cpuStageSummary = Object.fromEntries(
    PERFORMANCE_CPU_STAGES.map((stage) => [
      stage,
      summarizeStage(frames.map((frame) => frame.cpuStages?.[stage] ?? 0))
    ])
  ) as Record<PerformanceCpuStage, PerformanceStageSummary>;
  const civilizationStageNames = [
    ...new Set(frames.flatMap((frame) => Object.keys(frame.civilizationStages ?? {})))
  ];
  const civilizationStageSummary = Object.fromEntries(
    civilizationStageNames.map((stage) => [
      stage,
      summarizeStage(frames.map((frame) => frame.civilizationStages?.[stage] ?? 0))
    ])
  );
  const longFrameDistribution: PerformanceLongFrameDistribution = {
    over16_67Ms: frameTimes.filter((value) => value > 16.67).length,
    over25Ms: frameTimes.filter((value) => value > 25).length,
    over50Ms: frameTimes.filter((value) => value > 50).length,
    over100Ms: frameTimes.filter((value) => value > 100).length
  };
  const longFrameAttribution = analyzedFrames
    .filter(({ frame }) => frame.frameMs > 16.67)
    .map((analyzed): PerformanceLongFrame => {
      const { frame } = analyzed;
      const stages = frame.cpuStages ?? {};
      const entries = PERFORMANCE_CPU_STAGES.map((stage) => [stage, stages[stage] ?? 0] as const);
      const measured = entries.reduce((sum, [, value]) => sum + value, 0);
      const dominant = entries.reduce((best, entry) => (entry[1] > best[1] ? entry : best), [
        "input",
        0
      ] as (typeof entries)[number]);
      const unattributed = Math.max(0, frame.cpuMs - measured);
      return {
        frameIndex: analyzed.frameIndex,
        elapsedSeconds: analyzed.elapsedSeconds,
        routeDistanceMeters: analyzed.routeDistanceMeters,
        routeRegion: analyzed.routeRegion,
        frameMs: frame.frameMs,
        cpuMs: frame.cpuMs,
        gpuMs: frame.gpuMs,
        cesiumGpuMs: frame.cesiumGpuMs ?? null,
        threeGpuMs: frame.threeGpuMs ?? null,
        dominantStage: unattributed > dominant[1] ? "unattributed" : dominant[0],
        dominantStageMs: Math.max(unattributed, dominant[1]),
        jsHeapDeltaBytes: frame.jsHeapDeltaBytes ?? null,
        churnCounters: analyzed.churnCounters,
        churnDeltas: analyzed.churnDeltas,
        stages,
        ...(frame.civilizationStages ? { civilizationStages: frame.civilizationStages } : {})
      };
    });
  const churnWindows = summarizeChurnWindows(analyzedFrames);
  const routeRegionSummary = summarizeRouteRegions(analyzedFrames);
  const sampleDurationSeconds =
    frameTimes.reduce((sum, value) => sum + Math.max(0, value), 0) / 1000;
  const routedFrames = analyzedFrames.filter(
    (entry): entry is AnalyzedPerformanceFrame & { routeDistanceMeters: number } =>
      entry.routeDistanceMeters !== null
  );
  const firstRoutedFrame = routedFrames[0];
  const lastRoutedFrame = routedFrames.at(-1);
  const routeStartDistanceMeters = firstRoutedFrame?.routeDistanceMeters ?? null;
  const routeEndDistanceMeters = lastRoutedFrame?.routeDistanceMeters ?? null;
  const routeDistanceTravelledMeters =
    routeStartDistanceMeters !== null && routeEndDistanceMeters !== null
      ? Math.max(0, routeEndDistanceMeters - routeStartDistanceMeters)
      : null;
  // Route positions are sampled at callback boundaries. The elapsed span
  // between the first and last samples therefore excludes the unmatched tail
  // interval, keeping the wall-clock speed paired to exactly the same bounds.
  const routeElapsedSeconds =
    firstRoutedFrame && lastRoutedFrame
      ? Math.max(0, lastRoutedFrame.startElapsedSeconds - firstRoutedFrame.startElapsedSeconds)
      : 0;
  const actualRouteSpeedKts =
    routeDistanceTravelledMeters !== null && routeElapsedSeconds > 0
      ? routeDistanceTravelledMeters / routeElapsedSeconds / 0.514444
      : null;
  const routeRegions = [
    ...new Set(
      analyzedFrames
        .map((entry) => entry.routeRegion)
        .filter((region): region is string => region !== null)
    )
  ];
  const last = frames.at(-1)?.frameBudget;
  const firstLamp = frames[0];
  const lastLamp = frames.at(-1);
  const counterDelta = (
    key: keyof Pick<
      PerformanceBenchmarkFrame,
      | "lampPhysicalPlanChanges"
      | "lampDensityChanges"
      | "lampTileAdmissions"
      | "lampTileRemovals"
      | "lampEmergencyTierChanges"
    >
  ): number => Math.max(0, (lastLamp?.[key] ?? 0) - (firstLamp?.[key] ?? 0));
  return {
    benchmark,
    quality,
    target,
    targetFps: last?.targetFps ?? (typeof target === "number" ? target : 0),
    sampleFrames: frames.length,
    sampleDurationSeconds,
    routeStartDistanceMeters,
    routeEndDistanceMeters,
    routeDistanceTravelledMeters,
    actualRouteSpeedKts,
    routeRegions,
    medianFps: fpsForFrame(percentile(frameTimes, 0.5)),
    averageFps: fpsForFrame(average(frameTimes)),
    onePercentLowFps: lowFps(frameTimes, 0.01),
    pointOnePercentLowFps: lowFps(frameTimes, 0.001),
    p50FrameMs: percentile(frameTimes, 0.5),
    p95FrameMs: percentile(frameTimes, 0.95),
    p99FrameMs: percentile(frameTimes, 0.99),
    maxFrameMs: Math.max(0, ...frameTimes),
    longFrames: frameTimes.filter(
      (value) => value > Math.max(20, (last?.targetFrameMs ?? 16.67) * 2)
    ).length,
    longFrameDistribution,
    cpuMedianMs: percentile(cpuTimes, 0.5),
    cpuP95Ms: percentile(cpuTimes, 0.95),
    cpuP99Ms: percentile(cpuTimes, 0.99),
    cesiumRenderP50Ms: cpuStageSummary.cesiumRender.medianMs,
    cesiumRenderP95Ms: cpuStageSummary.cesiumRender.p95Ms,
    gpuMedianMs: gpuTimes.length ? percentile(gpuTimes, 0.5) : null,
    gpuP95Ms: gpuTimes.length ? percentile(gpuTimes, 0.95) : null,
    gpuP99Ms: gpuTimes.length ? percentile(gpuTimes, 0.99) : null,
    gpuSampleFrames: gpuTimes.length,
    gpuSampleCoverage: frames.length > 0 ? gpuTimes.length / frames.length : 0,
    cesiumGpuMedianMs: cesiumGpuTimes.length ? percentile(cesiumGpuTimes, 0.5) : null,
    cesiumGpuP95Ms: cesiumGpuTimes.length ? percentile(cesiumGpuTimes, 0.95) : null,
    threeGpuMedianMs: threeGpuTimes.length ? percentile(threeGpuTimes, 0.5) : null,
    threeGpuP95Ms: threeGpuTimes.length ? percentile(threeGpuTimes, 0.95) : null,
    gpuTimingModel: "concurrent-context-max",
    drawCalls: Math.round(average(frames.map((frame) => frame.drawCalls))),
    triangles: Math.round(average(frames.map((frame) => frame.triangles))),
    roadVertices: Math.round(average(frames.map((frame) => frame.roadVertices))),
    roadTriangles: Math.round(average(frames.map((frame) => frame.roadTriangles))),
    roadLightInstances: Math.round(average(frames.map((frame) => frame.roadLightInstances ?? 0))),
    cesiumCommands: Math.round(average(frames.map((frame) => frame.cesiumCommands ?? 0))),
    cesiumPrimitives: Math.round(average(frames.map((frame) => frame.cesiumPrimitives ?? 0))),
    candidateLampFixtures: Math.round(
      average(frames.map((frame) => frame.candidateLampFixtures ?? 0))
    ),
    selectedLampFixtures: Math.round(
      average(frames.map((frame) => frame.selectedLampFixtures ?? 0))
    ),
    materializedLampBillboards: Math.round(
      average(frames.map((frame) => frame.materializedLampBillboards ?? 0))
    ),
    visibleLampBillboards: Math.round(
      average(frames.map((frame) => frame.visibleLampBillboards ?? 0))
    ),
    connectorLampCandidates: Math.round(
      average(frames.map((frame) => frame.connectorLampCandidates ?? 0))
    ),
    connectorLampSelected: Math.round(
      average(frames.map((frame) => frame.connectorLampSelected ?? 0))
    ),
    connectorLampMaterialized: Math.round(
      average(frames.map((frame) => frame.connectorLampMaterialized ?? 0))
    ),
    lampCollections: Math.round(average(frames.map((frame) => frame.lampCollections ?? 0))),
    destroyedLampCollections: Math.round(
      average(frames.map((frame) => frame.destroyedLampCollections ?? 0))
    ),
    sceneLampPrimitiveOwners: Math.round(
      average(frames.map((frame) => frame.sceneLampPrimitiveOwners ?? 0))
    ),
    materializedLampTiles: Math.round(
      average(frames.map((frame) => frame.materializedLampTiles ?? 0))
    ),
    visibleRoadGlowSegments: Math.round(
      average(frames.map((frame) => frame.visibleRoadGlowSegments ?? 0))
    ),
    roadGlowVertices: Math.round(average(frames.map((frame) => frame.roadGlowVertices ?? 0))),
    roadGlowPrimitives: Math.round(average(frames.map((frame) => frame.roadGlowPrimitives ?? 0))),
    roadCheapCorridorCollections: Math.round(
      average(frames.map((frame) => frame.roadCheapCorridorCollections ?? 0))
    ),
    roadSurfacePrimitives: Math.round(
      average(frames.map((frame) => frame.roadSurfacePrimitives ?? 0))
    ),
    roadShoulderPrimitives: Math.round(
      average(frames.map((frame) => frame.roadShoulderPrimitives ?? 0))
    ),
    roadMarkingPrimitives: Math.round(
      average(frames.map((frame) => frame.roadMarkingPrimitives ?? 0))
    ),
    roadBridgeCollections: Math.round(
      average(frames.map((frame) => frame.roadBridgeCollections ?? 0))
    ),
    roadConnectorJunctions: Math.round(
      average(frames.map((frame) => frame.roadConnectorJunctions ?? 0))
    ),
    trafficStreams: Math.round(average(frames.map((frame) => frame.trafficStreams ?? 0))),
    trafficCollections: Math.round(average(frames.map((frame) => frame.trafficCollections ?? 0))),
    trafficInstances: Math.round(average(frames.map((frame) => frame.trafficInstances ?? 0))),
    buildingActiveTiles: Math.round(average(frames.map((frame) => frame.buildingActiveTiles ?? 0))),
    buildingActiveBuildings: Math.round(
      average(frames.map((frame) => frame.buildingActiveBuildings ?? 0))
    ),
    buildingMassingChunks: Math.round(
      average(frames.map((frame) => frame.buildingMassingChunks ?? 0))
    ),
    buildingMassingBuildings: Math.round(
      average(frames.map((frame) => frame.buildingMassingBuildings ?? 0))
    ),
    buildingStructuralChunks: Math.round(
      average(frames.map((frame) => frame.buildingStructuralChunks ?? 0))
    ),
    buildingStructuralBuildings: Math.round(
      average(frames.map((frame) => frame.buildingStructuralBuildings ?? 0))
    ),
    buildingFullChunks: Math.round(average(frames.map((frame) => frame.buildingFullChunks ?? 0))),
    buildingFullBuildings: Math.round(
      average(frames.map((frame) => frame.buildingFullBuildings ?? 0))
    ),
    obstructionLights: Math.round(average(frames.map((frame) => frame.obstructionLights ?? 0))),
    roadFetchMaxMs: Math.max(0, ...frames.map((frame) => frame.roadFetchMaxMs ?? 0)),
    roadDecodeMaxMs: Math.max(0, ...frames.map((frame) => frame.roadDecodeMaxMs ?? 0)),
    roadActivationMaxMs: Math.max(0, ...frames.map((frame) => frame.roadActivationMaxMs ?? 0)),
    buildingFetchMaxMs: Math.max(0, ...frames.map((frame) => frame.buildingFetchMaxMs ?? 0)),
    buildingDecodeMaxMs: Math.max(0, ...frames.map((frame) => frame.buildingDecodeMaxMs ?? 0)),
    buildingActivationMaxMs: Math.max(
      0,
      ...frames.map((frame) => frame.buildingActivationMaxMs ?? 0)
    ),
    buildingWorkerMaxMs: Math.max(0, ...frames.map((frame) => frame.buildingWorkerMaxMs ?? 0)),
    buildingUploadMaxMs: Math.max(0, ...frames.map((frame) => frame.buildingUploadMaxMs ?? 0)),
    buildingVertices: Math.round(average(frames.map((frame) => frame.buildingVertices))),
    maximumStreamingQueue: Math.max(0, ...frames.map((frame) => frame.streamingQueue)),
    roadRebuildQueueNonZeroSamples: frames.filter((frame) => frame.roadRebuildQueue > 0).length,
    maximumRoadRebuildQueue: Math.max(0, ...frames.map((frame) => frame.roadRebuildQueue)),
    lampPhysicalPlanChangeDelta: counterDelta("lampPhysicalPlanChanges"),
    lampDensityChangeDelta: counterDelta("lampDensityChanges"),
    lampTileAdmissionDelta: counterDelta("lampTileAdmissions"),
    lampTileRemovalDelta: counterDelta("lampTileRemovals"),
    lampEmergencyTierChangeDelta: counterDelta("lampEmergencyTierChanges"),
    lampGuardTierChangesObserved: Math.max(
      0,
      new Set(frames.map((frame) => frame.lampGuardTier)).size - 1
    ),
    medianJsHeapBytes: heapBytes.length ? percentile(heapBytes, 0.5) : null,
    heapGrowthP95Bytes: heapDeltas.length ? percentile(heapDeltas, 0.95) : null,
    inferredGcFrames: heapDeltas.filter((delta) => delta < -1_000_000).length,
    cpuStageSummary,
    civilizationStageSummary,
    longFrameAttribution,
    churnWindows,
    routeRegionSummary,
    averageGovernorLevel: average(frames.map((frame) => frame.frameBudget.governorLevel)),
    averageResolutionScale: average(budgets.map((budget) => budget.resolutionScale)),
    averageRoadDetail: average(budgets.map((budget) => budget.roadDetail)),
    averageRoadLightDensity: average(budgets.map((budget) => budget.roadLightDensity)),
    averageBuildingDetail: average(budgets.map((budget) => budget.buildingDetail)),
    averageWindowDetail: average(budgets.map((budget) => budget.windowDetail)),
    averageTerrainSse: average(frames.map((frame) => frame.terrainSse)),
    averageOsmBuildingSse: average(frames.map((frame) => frame.osmBuildingSse)),
    proceduralBuildings: Math.round(average(frames.map((frame) => frame.proceduralBuildings))),
    irregularBuildings: Math.round(average(frames.map((frame) => frame.irregularBuildings))),
    premiumMatchedIdentities: Math.round(
      average(frames.map((frame) => frame.premiumMatchedIdentities))
    ),
    maximumPremiumPending: Math.max(
      0,
      ...frames.map((frame) => frame.premiumPendingRepresentations)
    ),
    maximumProceduralRecovery: Math.max(
      0,
      ...frames.map((frame) => frame.proceduralRecoveryRepresentations)
    ),
    unsustainable: frames.some((frame) => frame.frameBudget.unsustainable)
  };
}
