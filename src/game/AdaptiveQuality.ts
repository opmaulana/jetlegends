import { DEFAULT_TARGET_FPS } from "../utils/constants";

export type FrameRateTarget = "auto" | 60 | 90 | 120 | 144 | "unlimited";
export type FrameBottleneck = "cpu" | "gpu" | "streaming" | "memory" | "balanced" | "unknown";

type VisualQuality = "low" | "medium" | "high" | "ultra";

export interface CivilizationRenderBudget {
  qualityPressure: number;
  resolutionScale: number;
  cesiumResolutionScale: number;
  terrainSseMultiplier: number;
  premiumBuildingSseMultiplier: number;
  roadDetail: number;
  roadShoulderDetail: number;
  roadMarkingDetail: number;
  roadLightDensity: number;
  roadGlowDensity: number;
  roadGlowRadius: number;
  streetLampDensity: number;
  streetLampDetailRadius: number;
  /**
   * Scene-wide ceiling on individual street-lamp billboards.
   *
   * Fixtures are the near-field night representation; corridor glow and the
   * building/Earth-at-Night emission carry the city at range. Without a global
   * ceiling every resident road tile materialised its own full fixture set, so
   * dense London admitted ~9,500 height-clamped billboards across 67 collections
   * and cost ~5.7 ms of Cesium render CPU per frame.
   */
  maxStreetLampInstances: number;
  trafficFlowDensity: number;
  trafficIndividualRadius: number;
  maxTrafficInstances: number;
  airportLightDetailRadius: number;
  obstructionLightRadius: number;
  generatedMassingRadius: number;
  semanticBuildingLightRadius: number;
  semanticBuildingHorizon: number;
  buildingBlueprintHorizon: number;
  buildingClusterRadius: number;
  buildingMassingRadius: number;
  buildingStructuralRadius: number;
  buildingFullGeometryRadius: number;
  buildingFacadeRadius: number;
  buildingWindowRadius: number;
  maxMassingInstances: number;
  maxStructuralBuildings: number;
  maxFullBuildings: number;
  maxBuildingVertices: number;
  artificialLightFieldQuality: number;
  buildingDetail: number;
  windowDetail: number;
  maxGpuUploadsPerFrame: number;
  hydrologyDetail: number;
  riverGeometryRadius: number;
  oceanSurfaceRadius: number;
  oceanWaveComplexity: number;
  oceanReflectionQuality: number;
  regionalCharacterDetail: number;
  weatherObservationRadius: number;
  cloudMacroQuality: number;
  cloudMesoQuality: number;
  cloudRaymarchSteps: number;
  cloudShadowQuality: number;
  atmosphericFlowRadius: number;
  terrainFlowRadius: number;
  terrainFlowResolution: number;
  wakeVortexCount: number;
  trafficWakeCount: number;
}

export interface FrameBudgetState {
  target: FrameRateTarget;
  targetFps: number;
  targetFrameMs: number;
  displayRefreshHz: number;
  instantaneousFrameMs: number;
  cpuFrameMs: number;
  gpuFrameMs: number | null;
  shortAverageMs: number;
  longAverageMs: number;
  p95Ms: number;
  p99Ms: number;
  pressure: number;
  bottleneck: FrameBottleneck;
  qualityPressure: number;
  governorLevel: number;
  unsustainable: boolean;
  budget: CivilizationRenderBudget;
}

export interface FrameBudgetSample {
  frameMs: number;
  cpuMs?: number;
  /**
   * Conservative wall-pressure proxy. When Cesium and Three use different
   * contexts this must be the slower context, never their sum: the browser may
   * overlap both command streams and the timer queries do not establish a
   * serial GPU timeline.
   */
  gpuMs?: number | null;
  streamingQueue?: number;
  memoryPressure?: number;
}

/** Convert independent WebGL timers into an honest bottleneck estimate. */
export function concurrentGpuPressureMs(
  cesiumMs: number | null | undefined,
  threeMs: number | null | undefined
): number | null {
  const values = [cesiumMs, threeMs].filter(
    (value): value is number => value != null && Number.isFinite(value) && value >= 0
  );
  return values.length ? Math.max(...values) : null;
}

export interface FrameGovernorDebugOverride {
  disabled?: boolean;
  frozen?: boolean;
  forcePressure?: number | null;
  forceTarget?: FrameRateTarget | null;
}

const AUTO_BUCKETS = [60, 90, 120, 144] as const;
const MAX_FRAME_SAMPLES = 600;
// A jet can enter a dense city far faster than a map camera can. React within
// one quarter-second evidence windows so Ultra reaches its sustainable city
// budget in about three seconds instead of lingering below target for six.
const DEGRADE_EVIDENCE_SECONDS = 0.25;
const RECOVERY_EVIDENCE_SECONDS = 2.5;
const UNSUSTAINABLE_EVIDENCE_SECONDS = 2;

const QUALITY_FLOORS: Record<VisualQuality, number> = {
  low: 0.55,
  medium: 0.57,
  high: 0.52,
  ultra: 0.6
};

export function frameBudgetMs(targetFps: number): number {
  return 1000 / Math.max(1, targetFps);
}

/** Stable refresh classes; odd panel modes map to the nearest useful budget. */
export function refreshClassFor(hertz: number): number {
  if (!Number.isFinite(hertz) || hertz <= 0) return 120;
  if (hertz >= 216) return 240;
  if (hertz >= 154) return 165;
  if (hertz >= 132) return 144;
  if (hertz >= 105) return 120;
  if (hertz >= 82) return 90;
  if (hertz >= 68) return 75;
  return 60;
}

export function refreshRateFromIntervals(intervalsMs: readonly number[]): number {
  const valid = intervalsMs.filter((value) => value >= 2.5 && value <= 40).sort((a, b) => a - b);
  if (valid.length < 30) return 120;
  const lower = Math.floor(valid.length * 0.2);
  const upper = Math.max(lower + 1, Math.ceil(valid.length * 0.55));
  const representative = valid.slice(lower, upper);
  const average = representative.reduce((sum, value) => sum + value, 0) / representative.length;
  return refreshClassFor(1000 / average);
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))];
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function stagedPressure(pressure: number, start: number, end: number): number {
  return clamp01((pressure - start) / Math.max(0.001, end - start));
}

/** Pure quality-pressure -> render budget mapping. Exported for policy tests. */
export function budgetFor(
  quality: VisualQuality,
  qualityPressure: number,
  bottleneck: FrameBottleneck
): CivilizationRenderBudget {
  const pressure = clamp01(qualityPressure);
  const floor = QUALITY_FLOORS[quality];
  const gpuPressure = pressure * (bottleneck === "gpu" || bottleneck === "balanced" ? 1 : 0.38);
  // Fragment/detail work is shed first. Main resolution is the final lever,
  // but it still has to reach its floor once a proven GPU/balanced overload
  // reaches the upper governor bands. Independent GPU timers corrected the
  // attribution model; they must not accidentally weaken the controller.
  const resolutionPressure =
    bottleneck === "gpu" || bottleneck === "balanced"
      ? stagedPressure(pressure, 0.22, 0.82)
      : stagedPressure(gpuPressure, 0.72, 1);
  const cloudMicroPressure = stagedPressure(gpuPressure, 0, 0.42);
  const reflectionPressure = stagedPressure(gpuPressure, 0.08, 0.58);
  const cpuPressure =
    pressure *
    (bottleneck === "cpu" || bottleneck === "streaming" || bottleneck === "memory"
      ? 1
      : bottleneck === "balanced"
        ? 0.82
        : 0.48);
  const detail = 1 - cpuPressure;
  return {
    qualityPressure: pressure,
    resolutionScale: 1 - resolutionPressure * (1 - floor),
    // Cesium owns the full-screen terrain/imagery/premium-building pass and is
    // the dominant Retina fill cost. Let that world buffer move farther than
    // the transparent Three aircraft/HUD layer under proven GPU pressure.
    cesiumResolutionScale: 1 - resolutionPressure * (1 - Math.max(0.52, floor - 0.06)),
    terrainSseMultiplier: 1 + gpuPressure * 0.8,
    premiumBuildingSseMultiplier: 1 + Math.max(cpuPressure, gpuPressure) * 1.5,
    roadDetail: 0.35 + detail * 0.65,
    roadShoulderDetail: (quality === "ultra" ? 0.3 : 0.05) + detail * 0.7,
    roadMarkingDetail: 0.2 + detail * 0.8,
    roadLightDensity: 0.35 + detail * 0.65,
    roadGlowDensity: 0.68 + detail * 0.32,
    roadGlowRadius: 45_000 + detail * 105_000,
    streetLampDensity: 0.12 + detail * 0.88,
    streetLampDetailRadius: 4_000 + detail * 26_000,
    // Emergency resident-cost ceiling, not a normal quality lever. Keeping it
    // independent of `qualityPressure` severs the governor -> lamp population
    // -> rebuild cost -> governor feedback loop. The renderer's physical LOD
    // normally stays below this; only sustained pathological population can
    // engage its discrete guard tiers.
    maxStreetLampInstances:
      quality === "low"
        ? 4_000
        : quality === "medium"
          ? 5_000
          : quality === "high"
            ? 5_500
            : 6_000,
    trafficFlowDensity: 0.42 + detail * 0.58,
    trafficIndividualRadius: 5_000 + detail * 35_000,
    maxTrafficInstances: Math.round(240 + detail * 1_760),
    airportLightDetailRadius: 35_000 + detail * 55_000,
    obstructionLightRadius: 12_000 + detail * 58_000,
    generatedMassingRadius: 120_000 + detail * 60_000,
    semanticBuildingLightRadius: 90_000 + detail * 90_000,
    // World existence is protected. Pressure shortens expensive tiers first;
    // it never shrinks semantic/blueprint residency into an empty hemisphere.
    semanticBuildingHorizon: 220_000,
    buildingBlueprintHorizon: 200_000,
    buildingClusterRadius: 180_000,
    buildingMassingRadius: 115_000 + detail * 35_000,
    buildingStructuralRadius: 24_000 + detail * 24_000,
    buildingFullGeometryRadius: 3_000 + detail * 5_000,
    buildingFacadeRadius: 1_200 + detail * 2_300,
    buildingWindowRadius: 500 + detail * 1_000,
    // The mass tier is semantic existence, not optional detail. The current
    // real NYC pack expands to ~39.6k identities; pressure may remove roofs,
    // façades and full geometry, but it may not erase half the city.
    maxMassingInstances: 50_000,
    maxStructuralBuildings: Math.round(1_000 + detail * 3_000),
    maxFullBuildings: Math.round(180 + detail * 820),
    maxBuildingVertices: Math.round(500_000 + detail * 2_500_000),
    artificialLightFieldQuality: 0.62 + detail * 0.38,
    buildingDetail: 0.48 + detail * 0.52,
    windowDetail: (quality === "ultra" ? 0.22 : quality === "high" ? 0.12 : 0.04) + detail * 0.78,
    maxGpuUploadsPerFrame:
      bottleneck === "streaming" ? 0 : pressure < 0.15 ? 3 : pressure < 0.62 ? 1 : 0,
    // Planetary environment budgets affect representation fidelity only.
    // Macro water/cloud/flow identity and every physics sample remain present.
    hydrologyDetail: 0.35 + detail * 0.65,
    riverGeometryRadius: 18_000 + detail * 82_000,
    oceanSurfaceRadius: 48_000 + detail * 44_000,
    oceanWaveComplexity: 0.25 + detail * 0.75,
    oceanReflectionQuality: 0.12 + (1 - reflectionPressure) * 0.88,
    regionalCharacterDetail: 0.35 + detail * 0.65,
    weatherObservationRadius: 240_000,
    cloudMacroQuality: 1,
    cloudMesoQuality: 0.3 + (1 - cloudMicroPressure) * 0.7,
    cloudRaymarchSteps: Math.round(16 + (1 - cloudMicroPressure) * 56),
    cloudShadowQuality: 0.15 + (1 - cloudMicroPressure) * 0.85,
    atmosphericFlowRadius: 160_000,
    terrainFlowRadius: 8_000 + detail * 34_000,
    terrainFlowResolution: 0.25 + detail * 0.75,
    wakeVortexCount: Math.round(32 + detail * 64),
    trafficWakeCount: Math.round(2 + detail * 10)
  };
}

/**
 * One target-relative visual governor for both renderers.
 *
 * It never paces rAF and never touches simulation frequency. It only decides
 * how much visual work the next rendered frame may admit.
 */
export class FrameBudgetGovernor {
  private quality: VisualQuality;
  private target: FrameRateTarget;
  private displayRefreshHz = DEFAULT_TARGET_FPS;
  private autoTargetFps = DEFAULT_TARGET_FPS;
  private readonly refreshIntervals: number[] = [];
  private refreshLocked = false;
  private readonly frameSamples: number[] = [];
  private shortAverageMs = 0;
  private longAverageMs = 0;
  private p95Ms = 0;
  private p99Ms = 0;
  private statsElapsed = 0;
  private qualityPressure = 0;
  private degradeEvidence = 0;
  private recoveryEvidence = 0;
  private unsustainableEvidence = 0;
  private autoDownshiftEvidence = 0;
  private autoUpshiftEvidence = 0;
  private budgetBottleneck: FrameBottleneck = "unknown";
  private budgetBottleneckCandidate: FrameBottleneck = "unknown";
  private budgetBottleneckEvidence = 0;
  private debugOverride: FrameGovernorDebugOverride = {};
  private stateValue: FrameBudgetState;

  constructor(options: { quality?: VisualQuality; target?: FrameRateTarget } = {}) {
    this.quality = options.quality ?? "high";
    this.target = options.target ?? "auto";
    this.stateValue = this.createState(0, 0, null, "unknown", false);
  }

  observeDisplayFrame(frameMs: number): void {
    if (this.refreshLocked || frameMs <= 0 || frameMs > 40) return;
    this.refreshIntervals.push(frameMs);
    if (this.refreshIntervals.length < 120) return;
    this.displayRefreshHz = refreshRateFromIntervals(this.refreshIntervals);
    this.autoTargetFps = this.maximumAutoBucket();
    this.refreshLocked = true;
    this.resetEvidence();
  }

  setTarget(target: FrameRateTarget): void {
    if (target === this.target) return;
    this.target = target;
    if (target === "auto") this.autoTargetFps = this.maximumAutoBucket();
    this.resetEvidence();
  }

  setQuality(quality: VisualQuality): void {
    if (quality === this.quality) return;
    this.quality = quality;
    this.resetEvidence();
  }

  setDebugOverride(override: FrameGovernorDebugOverride): void {
    const targetChanged = override.forceTarget !== this.debugOverride.forceTarget;
    this.debugOverride = { ...override };
    if (targetChanged) this.resetEvidence();
  }

  reset(): void {
    this.frameSamples.length = 0;
    this.shortAverageMs = 0;
    this.longAverageMs = 0;
    this.p95Ms = 0;
    this.p99Ms = 0;
    this.resetEvidence();
  }

  update(sample: FrameBudgetSample): CivilizationRenderBudget {
    const frameMs = Math.max(0, sample.frameMs);
    const dt = Math.min(0.1, frameMs / 1000);
    if (frameMs > 0 && frameMs <= 250) {
      this.frameSamples.push(frameMs);
      if (this.frameSamples.length > MAX_FRAME_SAMPLES) this.frameSamples.shift();
      this.shortAverageMs = this.shortAverageMs
        ? this.shortAverageMs + (frameMs - this.shortAverageMs) * 0.16
        : frameMs;
      this.longAverageMs = this.longAverageMs
        ? this.longAverageMs + (frameMs - this.longAverageMs) * 0.025
        : frameMs;
      this.statsElapsed += dt;
      if (this.statsElapsed >= 0.5) {
        this.statsElapsed = 0;
        this.p95Ms = percentile(this.frameSamples, 0.95);
        this.p99Ms = percentile(this.frameSamples, 0.99);
      }
    }

    const targetFps = this.effectiveTargetFps;
    const targetMs = frameBudgetMs(targetFps);
    const effectiveTarget = this.debugOverride.forceTarget ?? this.target;
    const pressure = effectiveTarget === "unlimited" ? 0 : this.shortAverageMs / targetMs;
    const gpuMs = sample.gpuMs ?? null;
    const cpuMs = Math.max(0, sample.cpuMs ?? 0);
    const bottleneck = this.classifyBottleneck(
      cpuMs,
      gpuMs,
      sample.streamingQueue ?? 0,
      sample.memoryPressure ?? 0,
      targetMs
    );
    this.updateBudgetBottleneck(bottleneck, dt);

    if (this.debugOverride.disabled) this.qualityPressure = 0;
    else if (this.debugOverride.forcePressure != null)
      this.qualityPressure = clamp01(this.debugOverride.forcePressure);
    else if (!this.debugOverride.frozen) {
      if (effectiveTarget !== "unlimited") this.adjustQuality(pressure, dt);
      else this.qualityPressure = Math.max(0, this.qualityPressure - dt * 0.25);
      this.adjustAutoTarget(pressure, dt);
    }

    const atFloor = this.qualityPressure >= 0.999;
    if (atFloor && pressure > 1.03) this.unsustainableEvidence += dt;
    else this.unsustainableEvidence = Math.max(0, this.unsustainableEvidence - dt * 0.5);
    const unsustainable = this.unsustainableEvidence >= UNSUSTAINABLE_EVIDENCE_SECONDS;
    this.stateValue = this.createState(frameMs, cpuMs, gpuMs, bottleneck, unsustainable);
    return this.stateValue.budget;
  }

  get state(): Readonly<FrameBudgetState> {
    return this.stateValue;
  }

  get renderScale(): number {
    return this.stateValue.budget.resolutionScale;
  }

  private get effectiveTargetFps(): number {
    const target = this.debugOverride.forceTarget ?? this.target;
    if (target === "auto") return this.autoTargetFps;
    if (target === "unlimited") return this.displayRefreshHz;
    return target;
  }

  private maximumAutoBucket(): number {
    let selected: number = AUTO_BUCKETS[0];
    for (const bucket of AUTO_BUCKETS) {
      if (bucket <= this.displayRefreshHz) selected = bucket;
    }
    return selected;
  }

  private adjustQuality(pressure: number, dt: number): void {
    if (pressure > 1.02) {
      this.degradeEvidence += dt;
      this.recoveryEvidence = 0;
    } else if (pressure < 0.82) {
      this.recoveryEvidence += dt;
      this.degradeEvidence = Math.max(0, this.degradeEvidence - dt);
    } else {
      this.degradeEvidence = Math.max(0, this.degradeEvidence - dt * 0.5);
      this.recoveryEvidence = Math.max(0, this.recoveryEvidence - dt * 0.25);
    }
    if (this.degradeEvidence >= DEGRADE_EVIDENCE_SECONDS) {
      this.qualityPressure = clamp01(this.qualityPressure + 0.08);
      this.degradeEvidence = 0;
    }
    if (this.recoveryEvidence >= RECOVERY_EVIDENCE_SECONDS) {
      this.qualityPressure = clamp01(this.qualityPressure - 0.025);
      this.recoveryEvidence = 0;
    }
  }

  private adjustAutoTarget(pressure: number, dt: number): void {
    if (this.target !== "auto") return;
    if (this.qualityPressure >= 0.999 && pressure > 1.12) this.autoDownshiftEvidence += dt;
    else this.autoDownshiftEvidence = Math.max(0, this.autoDownshiftEvidence - dt * 0.25);
    if (this.qualityPressure <= 0.001 && pressure < 0.68) this.autoUpshiftEvidence += dt;
    else this.autoUpshiftEvidence = Math.max(0, this.autoUpshiftEvidence - dt * 0.25);

    if (this.autoDownshiftEvidence >= 8) {
      const lower = [...AUTO_BUCKETS].reverse().find((bucket) => bucket < this.autoTargetFps);
      if (lower) this.autoTargetFps = lower;
      this.autoDownshiftEvidence = 0;
      this.qualityPressure = Math.min(this.qualityPressure, 0.82);
    }
    if (this.autoUpshiftEvidence >= 15) {
      const maximum = this.maximumAutoBucket();
      const higher = AUTO_BUCKETS.find(
        (bucket) => bucket > this.autoTargetFps && bucket <= maximum
      );
      if (higher) this.autoTargetFps = higher;
      this.autoUpshiftEvidence = 0;
    }
  }

  private classifyBottleneck(
    cpuMs: number,
    gpuMs: number | null,
    streamingQueue: number,
    memoryPressure: number,
    targetMs: number
  ): FrameBottleneck {
    if (streamingQueue > 8 && cpuMs > targetMs * 0.7) return "streaming";
    if (gpuMs === null || gpuMs <= 0) {
      if (memoryPressure >= 0.88) return "memory";
      return cpuMs > targetMs ? "cpu" : "unknown";
    }
    const cpuHeavy = cpuMs > targetMs * 0.75;
    const gpuHeavy = gpuMs > targetMs * 0.75;
    if (
      cpuHeavy &&
      gpuHeavy &&
      Math.max(cpuMs, gpuMs) / Math.max(0.1, Math.min(cpuMs, gpuMs)) < 1.35
    ) {
      return "balanced";
    }
    if (gpuMs > cpuMs * 1.2) return "gpu";
    if (cpuMs > gpuMs * 1.2) return memoryPressure >= 0.88 ? "memory" : "cpu";
    if (gpuHeavy) return "balanced";
    return memoryPressure >= 0.88 ? "memory" : "balanced";
  }

  /**
   * Render budgets drive expensive representation changes, so they must not
   * flip between CPU and GPU policy on alternating timer samples. Reporting
   * remains instantaneous; the visual policy changes only after sustained
   * evidence.
   */
  private updateBudgetBottleneck(next: FrameBottleneck, dt: number): void {
    if (this.budgetBottleneck === "unknown") {
      this.budgetBottleneck = next;
      this.budgetBottleneckCandidate = next;
      return;
    }
    if (next === this.budgetBottleneck) {
      this.budgetBottleneckCandidate = next;
      this.budgetBottleneckEvidence = 0;
      return;
    }
    if (next !== this.budgetBottleneckCandidate) {
      this.budgetBottleneckCandidate = next;
      this.budgetBottleneckEvidence = 0;
    }
    this.budgetBottleneckEvidence += dt;
    if (this.budgetBottleneckEvidence < 0.75) return;
    this.budgetBottleneck = next;
    this.budgetBottleneckEvidence = 0;
  }

  private createState(
    frameMs: number,
    cpuMs: number,
    gpuMs: number | null,
    bottleneck: FrameBottleneck,
    unsustainable: boolean
  ): FrameBudgetState {
    const targetFps = this.effectiveTargetFps;
    const targetFrameMs = frameBudgetMs(targetFps);
    const effectiveTarget = this.debugOverride.forceTarget ?? this.target;
    const pressure = effectiveTarget === "unlimited" ? 0 : this.shortAverageMs / targetFrameMs;
    return {
      target: this.target,
      targetFps,
      targetFrameMs,
      displayRefreshHz: this.displayRefreshHz,
      instantaneousFrameMs: frameMs,
      cpuFrameMs: cpuMs,
      gpuFrameMs: gpuMs,
      shortAverageMs: this.shortAverageMs,
      longAverageMs: this.longAverageMs,
      p95Ms: this.p95Ms,
      p99Ms: this.p99Ms,
      pressure,
      bottleneck,
      qualityPressure: this.qualityPressure,
      governorLevel: Math.round(this.qualityPressure * 10),
      unsustainable,
      budget: budgetFor(this.quality, this.qualityPressure, this.budgetBottleneck)
    };
  }

  private resetEvidence(): void {
    this.degradeEvidence = 0;
    this.recoveryEvidence = 0;
    this.unsustainableEvidence = 0;
    this.autoDownshiftEvidence = 0;
    this.autoUpshiftEvidence = 0;
    this.budgetBottleneckCandidate = this.budgetBottleneck;
    this.budgetBottleneckEvidence = 0;
  }
}
