import { describe, expect, it } from "vitest";
import {
  concurrentGpuPressureMs,
  FrameBudgetGovernor,
  frameBudgetMs,
  refreshRateFromIntervals
} from "../../src/game/AdaptiveQuality";

function run(
  governor: FrameBudgetGovernor,
  frameMs: number,
  seconds: number,
  cpuMs = frameMs * 0.7,
  gpuMs: number | null = frameMs * 0.85
): void {
  const frames = Math.ceil((seconds * 1000) / frameMs);
  for (let index = 0; index < frames; index += 1) {
    governor.update({ frameMs, cpuMs, gpuMs });
  }
}

describe("FrameBudgetGovernor", () => {
  it("never presents independent WebGL context timers as serial wall time", () => {
    expect(concurrentGpuPressureMs(12, 9)).toBe(12);
    expect(concurrentGpuPressureMs(null, 7)).toBe(7);
    expect(concurrentGpuPressureMs(null, undefined)).toBeNull();
  });
  it("converts every explicit target into its own frame-time contract", () => {
    expect(frameBudgetMs(60)).toBeCloseTo(16.667, 2);
    expect(frameBudgetMs(90)).toBeCloseTo(11.111, 2);
    expect(frameBudgetMs(120)).toBeCloseTo(8.333, 2);
    expect(frameBudgetMs(144)).toBeCloseTo(6.944, 2);
  });

  it("classifies a stable 144 Hz display without relying on device metadata", () => {
    expect(refreshRateFromIntervals(Array.from({ length: 120 }, () => 1000 / 144))).toBe(144);
  });

  it("keeps full visual budget when a 120 Hz target is met", () => {
    const governor = new FrameBudgetGovernor({ target: 120, quality: "high" });
    run(governor, 8, 8);
    expect(governor.state.qualityPressure).toBe(0);
    expect(governor.state.budget.resolutionScale).toBe(1);
  });

  it("degrades quickly and recovers slowly under target-relative pressure", () => {
    const governor = new FrameBudgetGovernor({ target: 120, quality: "high" });
    run(governor, 16.7, 4);
    const stressed = governor.state.qualityPressure;
    expect(stressed).toBeGreaterThan(0.3);
    run(governor, 5, 4);
    expect(governor.state.qualityPressure).toBeLessThan(stressed);
    expect(governor.state.qualityPressure).toBeGreaterThan(0);
  });

  it("holds hard visual floors and reports an unsustainable selected target", () => {
    const governor = new FrameBudgetGovernor({ target: 144, quality: "ultra" });
    run(governor, 33, 18);
    expect(governor.state.budget.resolutionScale).toBeGreaterThanOrEqual(0.6);
    expect(governor.state.unsustainable).toBe(true);
  });

  it("distinguishes CPU, GPU, and streaming pressure", () => {
    const cpu = new FrameBudgetGovernor({ target: 60 });
    cpu.update({ frameMs: 20, cpuMs: 18, gpuMs: 5 });
    expect(cpu.state.bottleneck).toBe("cpu");

    const gpu = new FrameBudgetGovernor({ target: 60 });
    gpu.update({ frameMs: 20, cpuMs: 5, gpuMs: 18 });
    expect(gpu.state.bottleneck).toBe("gpu");

    const streaming = new FrameBudgetGovernor({ target: 60 });
    streaming.update({ frameMs: 20, cpuMs: 13, gpuMs: 4, streamingQueue: 20 });
    expect(streaming.state.bottleneck).toBe("streaming");

    const memory = new FrameBudgetGovernor({ target: 60 });
    memory.update({ frameMs: 12, cpuMs: 5, gpuMs: 5, memoryPressure: 0.91 });
    expect(memory.state.bottleneck).toBe("memory");
  });

  it("uses different visual levers for CPU and GPU bottlenecks", () => {
    const cpu = new FrameBudgetGovernor({ target: 120, quality: "high" });
    const gpu = new FrameBudgetGovernor({ target: 120, quality: "high" });
    run(cpu, 16, 4, 15, 4);
    run(gpu, 16, 4, 4, 15);
    expect(cpu.state.budget.buildingDetail).toBeLessThan(gpu.state.budget.buildingDetail);
    expect(gpu.state.budget.resolutionScale).toBeLessThan(cpu.state.budget.resolutionScale);
    expect(gpu.state.budget.cloudRaymarchSteps).toBeLessThan(72);
    expect(gpu.state.budget.cloudResolutionScale).toBeLessThan(
      cpu.state.budget.cloudResolutionScale
    );
    // The night light field is GPU fill only: CPU pressure must not dim the city.
    expect(cpu.state.budget.roadLightDensity).toBe(1);
    expect(cpu.state.budget.trafficFlowDensity).toBe(1);
    expect(gpu.state.budget.roadLightDensity).toBeLessThanOrEqual(1);
    expect(cpu.state.budget.generatedMassingRadius).toBeGreaterThan(
      cpu.state.budget.trafficIndividualRadius
    );
    expect(cpu.state.budget.artificialLightFieldQuality).toBeGreaterThanOrEqual(0.62);
  });

  it("keeps production work budgets inside deterministic hard caps", () => {
    const governor = new FrameBudgetGovernor({ target: 120, quality: "ultra" });
    run(governor, 40, 12, 34, 36);
    const budget = governor.state.budget;

    expect(budget.maxBuildingVertices).toBeLessThanOrEqual(3_000_000);
    expect(budget.trafficIndividualRadius).toBeLessThanOrEqual(12_000);
    expect(budget.trafficIndividualRadius).toBeGreaterThanOrEqual(6_000);
    expect(budget.cloudResolutionScale).toBeGreaterThanOrEqual(0.25);
    expect(budget.cloudResolutionScale).toBeLessThanOrEqual(0.5);
    expect(budget.cloudRaymarchSteps).toBeGreaterThanOrEqual(16);
    expect(budget.cloudRaymarchSteps).toBeLessThanOrEqual(72);
    expect(budget.oceanSurfaceRadius).toBeLessThanOrEqual(92_000);
    expect(budget.oceanWaveComplexity).toBeLessThanOrEqual(1);
    expect(budget.wakeVortexCount).toBeLessThanOrEqual(96);
    expect(budget.trafficWakeCount).toBeLessThanOrEqual(12);
    expect(budget.maxGpuUploadsPerFrame).toBeGreaterThanOrEqual(0);
    expect(budget.maxGpuUploadsPerFrame).toBeLessThanOrEqual(3);
  });

  it("does not impose a synthetic limiter in Unlimited mode", () => {
    const governor = new FrameBudgetGovernor({ target: "unlimited" });
    run(governor, 30, 10);
    expect(governor.state.pressure).toBe(0);
    expect(governor.state.qualityPressure).toBe(0);
  });

  it("does not degrade an explicit 60 target for an 11 ms frame", () => {
    const governor = new FrameBudgetGovernor({ target: 60 });
    run(governor, 11, 10);
    expect(governor.state.qualityPressure).toBe(0);
  });

  it("changes pressure contracts immediately when the selected target changes", () => {
    const governor = new FrameBudgetGovernor({ target: 60 });
    run(governor, 11, 3);
    governor.setTarget(120);
    run(governor, 11, 3);
    expect(governor.state.targetFrameMs).toBeCloseTo(1000 / 120);
    expect(governor.state.qualityPressure).toBeGreaterThan(0);
  });

  it("does not pump detail during alternating near-budget frames", () => {
    const governor = new FrameBudgetGovernor({ target: 120 });
    for (let index = 0; index < 1_200; index += 1) {
      const frameMs = index % 2 === 0 ? 6.5 : 9.5;
      governor.update({ frameMs, cpuMs: 5, gpuMs: 7 });
    }
    expect(governor.state.qualityPressure).toBe(0);
  });

  it("downshifts AUTO only after a sustained unsustainable high-refresh load", () => {
    const governor = new FrameBudgetGovernor({ target: "auto" });
    for (let index = 0; index < 120; index += 1) governor.observeDisplayFrame(1000 / 144);
    expect(governor.state.displayRefreshHz).toBe(120); // state publishes on the next sample
    governor.update({ frameMs: 1000 / 144, cpuMs: 4, gpuMs: 5 });
    expect(governor.state.targetFps).toBe(144);
    run(governor, 24, 15, 18, 10);
    expect(governor.state.targetFps).toBeLessThan(144);
  });

  it("temporarily forces a DEV target without mutating the player preference", () => {
    const governor = new FrameBudgetGovernor({ target: 60 });
    governor.setDebugOverride({ forceTarget: 144 });
    governor.update({ frameMs: 8, cpuMs: 4, gpuMs: 6 });
    expect(governor.state.target).toBe(60);
    expect(governor.state.targetFps).toBe(144);

    governor.setDebugOverride({ forceTarget: null });
    governor.update({ frameMs: 8, cpuMs: 4, gpuMs: 6 });
    expect(governor.state.target).toBe(60);
    expect(governor.state.targetFps).toBe(60);
  });
});
