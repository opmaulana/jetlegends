import { describe, expect, it } from "vitest";

import {
  IncrementalRoadMetricPreparation,
  PreparedRoadMetricGeometryCache,
  emptyPreparedRoadMetricCacheTelemetry,
  preparedRoadMetricGeometryKey,
  type PreparedRoadMetricPayload
} from "../../src/world/roads/PreparedRoadMetricGeometry";

function payload(id: string, vertices = 2): PreparedRoadMetricPayload {
  return {
    id,
    component: "pavement",
    values: new Float64Array(vertices * 3),
    indices: new Uint16Array(Math.max(0, vertices - 2) * 3),
    boundingCenter: [0, 0, 0],
    boundingRadius: 1,
    vertices,
    triangles: Math.max(0, vertices - 2)
  };
}

const keyInput = {
  batchId: "tile:0",
  semanticRevision: 7,
  tier: "FULL_METRIC" as const,
  styleRevision: "metric-v1|ultra"
};

describe("prepared road metric geometry key", () => {
  it("reuses unchanged semantics across relevance-only movement", () => {
    const core = preparedRoadMetricGeometryKey(keyInput);
    const afterMid = preparedRoadMetricGeometryKey({ ...keyInput });
    expect(afterMid).toBe(core);
  });

  it("invalidates semantic and style changes", () => {
    const current = preparedRoadMetricGeometryKey(keyInput);
    expect(preparedRoadMetricGeometryKey({ ...keyInput, semanticRevision: 8 })).not.toBe(current);
    expect(
      preparedRoadMetricGeometryKey({ ...keyInput, styleRevision: "metric-v2|ultra" })
    ).not.toBe(current);
  });
});

describe("incremental road metric preparation", () => {
  it("stops on elapsed time, resumes deterministically, and equals the reference", () => {
    const sources = ["a", "b", "c", "d"];
    let clock = 0;
    const task = new IncrementalRoadMetricPreparation({
      key: keyInput,
      sources,
      prepare: (id) => {
        clock += 0.6;
        return [payload(id)];
      }
    });

    const first = task.step({ budgetMs: 1, maxSources: 20, now: () => clock });
    expect(first.processed).toBe(2);
    expect(first.completed).toBe(false);
    expect(task.cursor).toBe(2);

    const second = task.step({ budgetMs: 1.5, maxSources: 20, now: () => clock });
    expect(second.completed).toBe(true);
    const prepared = task.finish();
    expect([...prepared.payloads.keys()]).toEqual(sources.map((id) => `pavement|${id}`));
    expect(prepared.instances).toBe(4);
    expect(prepared.vertices).toBe(8);
  });

  it("reports a single-source overrun instead of hiding it", () => {
    let clock = 0;
    const task = new IncrementalRoadMetricPreparation({
      key: keyInput,
      sources: ["slow", "later"],
      prepare: (id) => {
        clock += id === "slow" ? 5 : 0.1;
        return [payload(id)];
      }
    });
    const result = task.step({ budgetMs: 1.5, maxSources: 20, now: () => clock });
    expect(result.processed).toBe(1);
    expect(result.overrunMs).toBeCloseTo(3.5);
    expect(result.worstMicroBatchMs).toBe(5);
  });
});

describe("prepared road metric cache", () => {
  it("tracks reuse, clears a removed tile, and never returns stale semantics", () => {
    const telemetry = emptyPreparedRoadMetricCacheTelemetry();
    const cache = new PreparedRoadMetricGeometryCache(10_000, telemetry);
    const task = new IncrementalRoadMetricPreparation({
      key: keyInput,
      sources: ["road"],
      prepare: (id) => [payload(id)]
    });
    task.step({ budgetMs: 1, maxSources: 1, now: () => 0 });
    const geometry = task.finish();
    cache.set(geometry);
    expect(cache.get(geometry.key)).toBe(geometry);
    expect(telemetry.cacheHits).toBe(1);
    expect(cache.deleteBatch(keyInput.batchId, true)).toBe(1);
    expect(cache.get(geometry.key)).toBeUndefined();
    expect(telemetry.staleSemanticInvalidations).toBe(1);
  });

  it("evicts least-recently-used batches to the byte bound", () => {
    const telemetry = emptyPreparedRoadMetricCacheTelemetry();
    const onePayloadBytes =
      payload("x", 20).values.byteLength + payload("x", 20).indices.byteLength + 96;
    const cache = new PreparedRoadMetricGeometryCache(onePayloadBytes + 1, telemetry);
    const make = (batchId: string) => {
      const task = new IncrementalRoadMetricPreparation({
        key: { ...keyInput, batchId },
        sources: [batchId],
        prepare: (id) => [payload(id, 20)]
      });
      task.step({ budgetMs: 1, maxSources: 1, now: () => 0 });
      return task.finish();
    };
    const first = make("first");
    const second = make("second");
    cache.set(first);
    cache.set(second);
    expect(cache.peek(first.key)).toBeUndefined();
    expect(cache.peek(second.key)).toBe(second);
    expect(telemetry.evictions).toBe(1);
    expect(telemetry.preparedBytes).toBeLessThanOrEqual(onePayloadBytes + 1);
  });
});
