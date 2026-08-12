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

export interface PerformanceLongFrame {
  frameMs: number;
  cpuMs: number;
  dominantStage: PerformanceCpuStage | "unattributed";
  dominantStageMs: number;
  jsHeapDeltaBytes: number | null;
  stages: Partial<Record<PerformanceCpuStage, number>>;
  civilizationStages?: Record<string, number>;
}

export interface PerformanceBenchmarkFrame {
  frameMs: number;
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
  roadGlowVertices?: number;
  trafficInstances?: number;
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
  medianFps: number;
  averageFps: number;
  onePercentLowFps: number;
  pointOnePercentLowFps: number;
  p50FrameMs: number;
  p95FrameMs: number;
  p99FrameMs: number;
  maxFrameMs: number;
  longFrames: number;
  cpuMedianMs: number;
  cpuP95Ms: number;
  gpuMedianMs: number | null;
  gpuP95Ms: number | null;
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
  roadGlowVertices: number;
  trafficInstances: number;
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
  medianJsHeapBytes: number | null;
  heapGrowthP95Bytes: number | null;
  inferredGcFrames: number;
  cpuStageSummary: Record<PerformanceCpuStage, PerformanceStageSummary>;
  civilizationStageSummary: Record<string, PerformanceStageSummary>;
  longFrameAttribution: PerformanceLongFrame[];
  averageGovernorLevel: number;
  averageResolutionScale: number;
  averageRoadDetail: number;
  averageRoadLightDensity: number;
  averageBuildingDetail: number;
  averageWindowDetail: number;
  averageCityClusterDensity: number;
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

function summarizeStage(values: readonly number[]): PerformanceStageSummary {
  return {
    medianMs: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(0, ...values)
  };
}

/** Deterministic steady-state capture. Warmup frames are excluded by the caller. */
export function summarizePerformanceBenchmark(
  benchmark: string,
  quality: QualityPreset,
  target: FrameRateTarget,
  frames: readonly PerformanceBenchmarkFrame[]
): PerformanceBenchmarkResult {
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
  const longFrameAttribution = frames
    .filter((frame) => frame.frameMs > 25 || frame.cpuMs > 25)
    .map((frame): PerformanceLongFrame => {
      const stages = frame.cpuStages ?? {};
      const entries = PERFORMANCE_CPU_STAGES.map((stage) => [stage, stages[stage] ?? 0] as const);
      const measured = entries.reduce((sum, [, value]) => sum + value, 0);
      const dominant = entries.reduce((best, entry) => (entry[1] > best[1] ? entry : best), [
        "input",
        0
      ] as (typeof entries)[number]);
      const unattributed = Math.max(0, frame.cpuMs - measured);
      return {
        frameMs: frame.frameMs,
        cpuMs: frame.cpuMs,
        dominantStage: unattributed > dominant[1] ? "unattributed" : dominant[0],
        dominantStageMs: Math.max(unattributed, dominant[1]),
        jsHeapDeltaBytes: frame.jsHeapDeltaBytes ?? null,
        stages,
        ...(frame.civilizationStages ? { civilizationStages: frame.civilizationStages } : {})
      };
    });
  const last = frames.at(-1)?.frameBudget;
  return {
    benchmark,
    quality,
    target,
    targetFps: last?.targetFps ?? (typeof target === "number" ? target : 0),
    sampleFrames: frames.length,
    medianFps: fpsForFrame(percentile(frameTimes, 0.5)),
    averageFps: fpsForFrame(average(frameTimes)),
    onePercentLowFps: fpsForFrame(percentile(frameTimes, 0.99)),
    pointOnePercentLowFps: fpsForFrame(percentile(frameTimes, 0.999)),
    p50FrameMs: percentile(frameTimes, 0.5),
    p95FrameMs: percentile(frameTimes, 0.95),
    p99FrameMs: percentile(frameTimes, 0.99),
    maxFrameMs: Math.max(0, ...frameTimes),
    longFrames: frameTimes.filter(
      (value) => value > Math.max(20, (last?.targetFrameMs ?? 16.67) * 2)
    ).length,
    cpuMedianMs: percentile(cpuTimes, 0.5),
    cpuP95Ms: percentile(cpuTimes, 0.95),
    gpuMedianMs: gpuTimes.length ? percentile(gpuTimes, 0.5) : null,
    gpuP95Ms: gpuTimes.length ? percentile(gpuTimes, 0.95) : null,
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
    roadGlowVertices: Math.round(average(frames.map((frame) => frame.roadGlowVertices ?? 0))),
    trafficInstances: Math.round(average(frames.map((frame) => frame.trafficInstances ?? 0))),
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
    medianJsHeapBytes: heapBytes.length ? percentile(heapBytes, 0.5) : null,
    heapGrowthP95Bytes: heapDeltas.length ? percentile(heapDeltas, 0.95) : null,
    inferredGcFrames: heapDeltas.filter((delta) => delta < -1_000_000).length,
    cpuStageSummary,
    civilizationStageSummary,
    longFrameAttribution,
    averageGovernorLevel: average(frames.map((frame) => frame.frameBudget.governorLevel)),
    averageResolutionScale: average(budgets.map((budget) => budget.resolutionScale)),
    averageRoadDetail: average(budgets.map((budget) => budget.roadDetail)),
    averageRoadLightDensity: average(budgets.map((budget) => budget.roadLightDensity)),
    averageBuildingDetail: average(budgets.map((budget) => budget.buildingDetail)),
    averageWindowDetail: average(budgets.map((budget) => budget.windowDetail)),
    averageCityClusterDensity: average(budgets.map((budget) => budget.cityClusterDensity)),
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
