import { describe, expect, it, vi } from "vitest";
import {
  DeferredRetirementQueue,
  RoadRepresentationLifecycle,
  emptyRoadLifecycleCounters,
  processElapsedBudget
} from "../../src/world/roads/RoadRepresentationLifecycle";

describe("RoadRepresentationLifecycle", () => {
  it("moves STABLE -> PREPARING -> READY_TO_SWAP -> STABLE", () => {
    const counters = emptyRoadLifecycleCounters();
    const lifecycle = new RoadRepresentationLifecycle("CORRIDOR", 7, counters);
    const request = lifecycle.request("FULL_METRIC");
    expect(lifecycle.state).toBe("PREPARE_REQUESTED");
    expect(lifecycle.beginPreparation(request)).toBe(true);
    expect(lifecycle.state).toBe("PREPARING");
    expect(lifecycle.markReady(request)).toBe(true);
    expect(lifecycle.state).toBe("READY_TO_SWAP");
    expect(lifecycle.completeSwap(request, false)).toBe(true);
    expect(lifecycle.currentTier).toBe("FULL_METRIC");
    expect(lifecycle.state).toBe("STABLE");
  });

  it("ignores a superseded preparation", () => {
    const counters = emptyRoadLifecycleCounters();
    const lifecycle = new RoadRepresentationLifecycle("FULL_METRIC", 3, counters);
    const mid = lifecycle.request("CORRIDOR");
    lifecycle.beginPreparation(mid);
    const core = lifecycle.request("FULL_METRIC");
    expect(lifecycle.markReady(mid)).toBe(false);
    expect(lifecycle.completeSwap(mid, false)).toBe(false);
    expect(lifecycle.desiredTier).toBe("FULL_METRIC");
    expect(core.revision).toBeGreaterThan(mid.revision);
    expect(counters.supersededPreparations).toBe(1);
    expect(counters.stalePreparedResults).toBe(2);
  });

  it("retains the old valid tier after preparation failure", () => {
    const counters = emptyRoadLifecycleCounters();
    const lifecycle = new RoadRepresentationLifecycle("SURFACE", 1, counters);
    const request = lifecycle.request("FULL_METRIC");
    lifecycle.beginPreparation(request);
    lifecycle.fail(request);
    expect(lifecycle.currentTier).toBe("SURFACE");
    expect(lifecycle.desiredTier).toBe("SURFACE");
    expect(lifecycle.state).toBe("STABLE");
    expect(counters.preparationFailures).toBe(1);
  });

  it("invalidates retained and preparing tiers on semantic revision", () => {
    const counters = emptyRoadLifecycleCounters();
    const lifecycle = new RoadRepresentationLifecycle("CORRIDOR", 10, counters);
    lifecycle.retain("FULL_METRIC");
    const request = lifecycle.request("SURFACE");
    lifecycle.beginPreparation(request);
    lifecycle.invalidateSemantic(11);
    expect(lifecycle.retainedTier).toBeUndefined();
    expect(lifecycle.prepared).toBeUndefined();
    expect(lifecycle.semanticRevision).toBe(11);
    expect(lifecycle.state).toBe("STABLE");
  });

  it("records retained CORE -> MID -> CORE reuse", () => {
    const counters = emptyRoadLifecycleCounters();
    const lifecycle = new RoadRepresentationLifecycle("FULL_METRIC", 2, counters);
    lifecycle.retain("FULL_METRIC");
    expect(lifecycle.reuseRetained("CORRIDOR")).toBe(false);
    expect(lifecycle.reuseRetained("FULL_METRIC")).toBe(true);
    expect(counters.retainedTierMisses).toBe(1);
    expect(counters.retainedTierHits).toBe(1);
  });

  it("installs a retained representation without entering preparation", () => {
    const counters = emptyRoadLifecycleCounters();
    const lifecycle = new RoadRepresentationLifecycle("CORRIDOR", 2, counters);
    const request = lifecycle.request("FULL_METRIC");
    expect(lifecycle.completeRetainedSwap(request)).toBe(true);
    expect(lifecycle.currentTier).toBe("FULL_METRIC");
    expect(counters.preparedBuilds).toBe(0);
    expect(counters.reusedRepresentations).toBe(1);
  });
});

describe("processElapsedBudget", () => {
  it("stops on elapsed time even when the operation safeguard is larger", () => {
    const queue = [1, 2, 3, 4];
    let clock = 0;
    const completed: number[] = [];
    const result = processElapsedBudget(
      queue,
      (item) => {
        completed.push(item);
        clock += 1.1;
      },
      { budgetMs: 2, maxOperations: 8, now: () => clock }
    );
    expect(completed).toEqual([1, 2]);
    expect(result.remaining).toBe(2);
    expect(result.elapsedMs).toBeCloseTo(2.2);
  });

  it("reports a single-operation overrun truthfully", () => {
    const queue = [1, 2];
    let clock = 0;
    const result = processElapsedBudget(
      queue,
      () => {
        clock += 12;
      },
      { budgetMs: 2, maxOperations: 8, now: () => clock }
    );
    expect(result.completed).toBe(1);
    expect(result.remaining).toBe(1);
    expect(result.overrunMs).toBe(10);
  });
});

describe("DeferredRetirementQueue", () => {
  it("defers destruction, respects budget, and never queues twice", () => {
    const queue = new DeferredRetirementQueue<object>();
    const first = {};
    const second = {};
    const destroy = vi.fn();
    expect(queue.enqueue(first, destroy)).toBe(true);
    expect(queue.enqueue(first, destroy)).toBe(false);
    expect(queue.enqueue(second, destroy)).toBe(true);
    let clock = 0;
    const result = queue.drain({
      budgetMs: 0.5,
      maxOperations: 8,
      now: () => clock++
    });
    expect(result.completed).toBe(1);
    expect(queue.size).toBe(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(queue.drainAll()).toBe(1);
    expect(destroy).toHaveBeenCalledTimes(2);
  });
});
