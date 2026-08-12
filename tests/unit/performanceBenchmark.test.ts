import { describe, expect, it } from "vitest";
import { FrameBudgetGovernor } from "../../src/game/AdaptiveQuality";
import { summarizePerformanceBenchmark } from "../../src/game/PerformanceBenchmark";

describe("performance benchmark capture", () => {
  it("records lows and tail latency from frame times, not subjective HUD readings", () => {
    const governor = new FrameBudgetGovernor({ target: 120 });
    const frames = [...Array.from({ length: 99 }, () => 8), 24].map((frameMs) => {
      governor.update({ frameMs, cpuMs: frameMs * 0.6, gpuMs: frameMs * 0.8 });
      return {
        frameMs,
        cpuMs: frameMs * 0.6,
        cesiumGpuMs: frameMs * 0.8,
        threeGpuMs: frameMs * 0.4,
        gpuMs: frameMs * 0.8,
        drawCalls: 100,
        triangles: 20_000,
        roadVertices: 4_000,
        roadTriangles: 8_000,
        buildingVertices: 8_000,
        streamingQueue: 2,
        jsHeapBytes: 100_000_000,
        terrainSse: 4,
        osmBuildingSse: 20,
        proceduralBuildings: 500,
        irregularBuildings: 200,
        premiumMatchedIdentities: 25,
        premiumPendingRepresentations: 2,
        proceduralRecoveryRepresentations: 1,
        frameBudget: { ...governor.state, budget: { ...governor.state.budget } }
      };
    });
    const result = summarizePerformanceBenchmark("PERF-TEST", "high", 120, frames);
    expect(result.medianFps).toBe(125);
    expect(result.p99FrameMs).toBe(8);
    expect(result.maxFrameMs).toBe(24);
    expect(result.drawCalls).toBe(100);
    expect(result.medianJsHeapBytes).toBe(100_000_000);
    expect(result.gpuTimingModel).toBe("concurrent-context-max");
    expect(result.cesiumGpuMedianMs).toBe(6.4);
    expect(result.threeGpuMedianMs).toBe(3.2);
  });
});
