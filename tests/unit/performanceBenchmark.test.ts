import { describe, expect, it } from "vitest";
import { FrameBudgetGovernor } from "../../src/game/AdaptiveQuality";
import { summarizePerformanceBenchmark } from "../../src/game/PerformanceBenchmark";

describe("performance benchmark capture", () => {
  it("records lows and tail latency from frame times, not subjective HUD readings", () => {
    const governor = new FrameBudgetGovernor({ target: 120 });
    const frames = [...Array.from({ length: 99 }, () => 8), 24].map((frameMs, index) => {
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
        cesiumCommands: 80,
        cesiumPrimitives: 30,
        candidateLampFixtures: 1_000,
        selectedLampFixtures: 600,
        materializedLampBillboards: 600,
        visibleLampBillboards: 240,
        connectorLampCandidates: 100,
        connectorLampSelected: 60,
        connectorLampMaterialized: 60,
        lampCollections: 12,
        materializedLampTiles: 12,
        visibleRoadGlowSegments: 90,
        buildingActiveTiles: 8,
        buildingActiveBuildings: 640,
        buildingMassingChunks: 8,
        buildingMassingBuildings: 640,
        buildingStructuralChunks: 5,
        buildingStructuralBuildings: 220,
        buildingFullChunks: 3,
        buildingFullBuildings: 48,
        buildingVertices: 8_000,
        streamingQueue: 2,
        roadRebuildQueue: 0,
        lampPhysicalPlanChanges: 10,
        lampDensityChanges: 20,
        lampTileAdmissions: 30,
        lampTileRemovals: 4,
        lampEmergencyTierChanges: 0,
        lampGuardTier: index < 50 ? 0 : 1,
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
    expect(result.onePercentLowFps).toBeCloseTo(1000 / 24);
    expect(result.pointOnePercentLowFps).toBeCloseTo(1000 / 24);
    expect(result.p99FrameMs).toBe(8);
    expect(result.maxFrameMs).toBe(24);
    expect(result.cpuP99Ms).toBe(4.8);
    expect(result.sampleDurationSeconds).toBeCloseTo(0.816);
    expect(result.routeStartDistanceMeters).toBeNull();
    expect(result.routeEndDistanceMeters).toBeNull();
    expect(result.routeDistanceTravelledMeters).toBeNull();
    expect(result.actualRouteSpeedKts).toBeNull();
    expect(result.routeRegions).toEqual([]);
    expect(result.cesiumRenderP50Ms).toBe(0);
    expect(result.cesiumRenderP95Ms).toBe(0);
    expect(result.drawCalls).toBe(100);
    expect(result.cesiumCommands).toBe(80);
    expect(result.cesiumPrimitives).toBe(30);
    expect(result.candidateLampFixtures).toBe(1_000);
    expect(result.selectedLampFixtures).toBe(600);
    expect(result.materializedLampBillboards).toBe(600);
    expect(result.visibleLampBillboards).toBe(240);
    expect(result.connectorLampCandidates).toBe(100);
    expect(result.connectorLampSelected).toBe(60);
    expect(result.connectorLampMaterialized).toBe(60);
    expect(result.lampCollections).toBe(12);
    expect(result.materializedLampTiles).toBe(12);
    expect(result.visibleRoadGlowSegments).toBe(90);
    expect(result.buildingActiveTiles).toBe(8);
    expect(result.buildingActiveBuildings).toBe(640);
    expect(result.buildingMassingChunks).toBe(8);
    expect(result.buildingStructuralChunks).toBe(5);
    expect(result.buildingFullChunks).toBe(3);
    expect(result.medianJsHeapBytes).toBe(100_000_000);
    expect(result.gpuTimingModel).toBe("concurrent-context-max");
    expect(result.cesiumGpuMedianMs).toBe(6.4);
    expect(result.threeGpuMedianMs).toBe(3.2);
    expect(result.gpuP99Ms).toBe(6.4);
    expect(result.gpuSampleFrames).toBe(100);
    expect(result.gpuSampleCoverage).toBe(1);
    expect(result.roadRebuildQueueNonZeroSamples).toBe(0);
    expect(result.maximumRoadRebuildQueue).toBe(0);
    expect(result.lampPhysicalPlanChangeDelta).toBe(0);
    expect(result.lampDensityChangeDelta).toBe(0);
    expect(result.lampTileAdmissionDelta).toBe(0);
    expect(result.lampTileRemovalDelta).toBe(0);
    expect(result.lampEmergencyTierChangeDelta).toBe(0);
    expect(result.lampGuardTierChangesObserved).toBe(1);
    expect(result.longFrameDistribution).toEqual({
      over16_67Ms: 1,
      over25Ms: 0,
      over50Ms: 0,
      over100Ms: 0
    });
    expect(result.longFrameAttribution[0]).toMatchObject({
      frameIndex: 99,
      routeDistanceMeters: null,
      routeRegion: null,
      churnCounters: {},
      churnDeltas: {}
    });
  });

  it("correlates route progress and cumulative churn with long frames and one-second windows", () => {
    const governor = new FrameBudgetGovernor({ target: 60 });
    const frameTimes = [10, 17, 26, 51, 101, 400, 450, 500, 500];
    const roadActivations = [10, 12, 15, 15, 20, 20, 22, 25, 29];
    const trafficBuilds = [2, 2, 3, 5, 5, 6, 6, 8, 9];
    const frames = frameTimes.map((frameMs, index) => {
      governor.update({ frameMs, cpuMs: frameMs * 0.75, gpuMs: null });
      return {
        frameIndex: 100 + index,
        routeDistanceMeters: index * 1_000,
        routeRegion: index < 3 ? "egll" : index < 6 ? "london" : "channel",
        churnCounters: {
          roadActivations: roadActivations[index],
          trafficBuilds: trafficBuilds[index]
        },
        frameMs,
        cpuMs: frameMs * 0.75,
        gpuMs: null,
        drawCalls: 100,
        triangles: 20_000,
        roadVertices: 4_000,
        roadTriangles: 8_000,
        buildingVertices: 8_000,
        streamingQueue: 0,
        roadRebuildQueue: 0,
        lampPhysicalPlanChanges: 0,
        lampDensityChanges: 0,
        lampTileAdmissions: 0,
        lampTileRemovals: 0,
        lampEmergencyTierChanges: 0,
        lampGuardTier: 0,
        jsHeapBytes: null,
        terrainSse: 4,
        osmBuildingSse: 20,
        proceduralBuildings: 500,
        irregularBuildings: 200,
        premiumMatchedIdentities: 25,
        premiumPendingRepresentations: 0,
        proceduralRecoveryRepresentations: 0,
        frameBudget: { ...governor.state, budget: { ...governor.state.budget } }
      };
    });

    const result = summarizePerformanceBenchmark("PERF-CHURN", "high", 60, frames);

    expect(result.sampleDurationSeconds).toBeCloseTo(2.055);
    expect(result.routeStartDistanceMeters).toBe(0);
    expect(result.routeEndDistanceMeters).toBe(8_000);
    expect(result.routeDistanceTravelledMeters).toBe(8_000);
    expect(result.actualRouteSpeedKts).toBeCloseTo(8_000 / 1.555 / 0.514444);
    expect(result.routeRegions).toEqual(["egll", "london", "channel"]);
    expect(result.gpuSampleFrames).toBe(0);
    expect(result.gpuSampleCoverage).toBe(0);

    expect(result.longFrameDistribution).toEqual({
      over16_67Ms: 8,
      over25Ms: 7,
      over50Ms: 6,
      over100Ms: 5
    });
    expect(result.longFrameAttribution).toHaveLength(8);
    expect(result.longFrameAttribution[0]).toMatchObject({
      frameIndex: 101,
      routeDistanceMeters: 1_000,
      routeRegion: "egll",
      churnCounters: { roadActivations: 12, trafficBuilds: 2 },
      churnDeltas: { roadActivations: 2 }
    });
    expect(result.longFrameAttribution[2]).toMatchObject({
      frameIndex: 103,
      routeDistanceMeters: 3_000,
      routeRegion: "london",
      churnDeltas: { trafficBuilds: 2 }
    });

    expect(result.churnWindows).toHaveLength(2);
    expect(result.churnWindows[0]).toMatchObject({
      startFrameIndex: 100,
      endFrameIndex: 106,
      startElapsedSeconds: 0,
      endElapsedSeconds: 1.055,
      durationSeconds: 1.055,
      startRouteDistanceMeters: 0,
      endRouteDistanceMeters: 6_000,
      routeRegions: ["egll", "london", "channel"],
      frameCount: 7,
      churnDeltas: { roadActivations: 12, trafficBuilds: 4 }
    });
    expect(result.churnWindows[0].churnRatesPerSecond.roadActivations).toBeCloseTo(12 / 1.055);
    expect(result.churnWindows[1]).toMatchObject({
      startFrameIndex: 107,
      endFrameIndex: 108,
      startElapsedSeconds: 1.055,
      startRouteDistanceMeters: 7_000,
      endRouteDistanceMeters: 8_000,
      routeRegions: ["channel"],
      frameCount: 2,
      churnDeltas: { roadActivations: 7, trafficBuilds: 3 }
    });
    expect(result.churnWindows[1].endElapsedSeconds).toBeCloseTo(2.055);
    expect(result.churnWindows[1].durationSeconds).toBeCloseTo(1);
    expect(result.churnWindows[1].churnRatesPerSecond).toEqual({
      roadActivations: expect.closeTo(7),
      trafficBuilds: expect.closeTo(3)
    });
    expect(result.routeRegionSummary.egll).toMatchObject({
      sampleFrames: 3,
      durationSeconds: 0.053,
      startRouteDistanceMeters: 0,
      endRouteDistanceMeters: 2_000,
      churnDeltas: { roadActivations: 5, trafficBuilds: 1 }
    });
    expect(result.routeRegionSummary.london).toMatchObject({
      sampleFrames: 3,
      durationSeconds: 0.552,
      startRouteDistanceMeters: 3_000,
      endRouteDistanceMeters: 5_000,
      churnDeltas: { roadActivations: 5, trafficBuilds: 3 }
    });
    expect(result.routeRegionSummary.channel).toMatchObject({
      sampleFrames: 3,
      durationSeconds: 1.45,
      startRouteDistanceMeters: 6_000,
      endRouteDistanceMeters: 8_000,
      churnDeltas: { roadActivations: 9, trafficBuilds: 3 }
    });
    expect(result.routeRegionSummary.channel.churnRatesPerSecond.roadActivations).toBeCloseTo(
      9 / 1.45
    );
  });

  it("includes lifecycle work from the first timed callback when given a warmup boundary", () => {
    const governor = new FrameBudgetGovernor({ target: 60 });
    governor.update({ frameMs: 20, cpuMs: 12, gpuMs: null });
    const result = summarizePerformanceBenchmark(
      "PERF-BOUNDARY",
      "ultra",
      60,
      [
        {
          frameMs: 20,
          cpuMs: 12,
          gpuMs: null,
          churnCounters: { roadActivations: 13, trafficBuilds: 7 },
          drawCalls: 0,
          triangles: 0,
          roadVertices: 0,
          roadTriangles: 0,
          buildingVertices: 0,
          streamingQueue: 0,
          roadRebuildQueue: 0,
          lampPhysicalPlanChanges: 0,
          lampDensityChanges: 0,
          lampTileAdmissions: 0,
          lampTileRemovals: 0,
          lampEmergencyTierChanges: 0,
          lampGuardTier: 0,
          jsHeapBytes: null,
          terrainSse: 0,
          osmBuildingSse: 0,
          proceduralBuildings: 0,
          irregularBuildings: 0,
          premiumMatchedIdentities: 0,
          premiumPendingRepresentations: 0,
          proceduralRecoveryRepresentations: 0,
          frameBudget: { ...governor.state, budget: { ...governor.state.budget } }
        }
      ],
      { roadActivations: 10, trafficBuilds: 5 }
    );

    expect(result.longFrameAttribution[0].churnDeltas).toEqual({
      roadActivations: 3,
      trafficBuilds: 2
    });
    expect(result.churnWindows[0].churnDeltas).toEqual({
      roadActivations: 3,
      trafficBuilds: 2
    });
  });
});
