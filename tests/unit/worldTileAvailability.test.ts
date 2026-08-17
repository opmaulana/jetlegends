import { describe, expect, it } from "vitest";

import { WorldTileAvailability } from "../../src/world/semantic/WorldTileAvailability";
import type { SemanticTileKind } from "../../src/world/semantic/SemanticWorld";

const REVISION = "jl-overture-2026-06-17.0-c1";

interface Recorded {
  bodies: { worldRevision: string; tiles: { kind: string; z: number; x: number; y: number }[] }[];
}

function stubFetch(
  states: Record<string, string>,
  recorded: Recorded,
  overrides: { revision?: string; status?: number } = {}
) {
  return (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Recorded["bodies"][number];
    recorded.bodies.push(body);
    if (overrides.status && overrides.status !== 200) {
      return { ok: false, status: overrides.status, json: async () => ({}) } as unknown as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        worldRevision: overrides.revision ?? body.worldRevision,
        tiles: body.tiles.map((tile) => ({
          ...tile,
          state: states[`${tile.kind}:${tile.z}/${tile.x}/${tile.y}`] ?? "MISSING"
        }))
      })
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

function query(kind: SemanticTileKind, z: number, x: number, y: number) {
  return { kind, address: { z, x, y } };
}

describe("WorldTileAvailability", () => {
  it("answers many addresses in one batched request, not one request per tile", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 100 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({ "roads:12/1/1": "READY" }, recorded)
    });

    const queries = Array.from({ length: 40 }, (_, index) => query("roads", 12, index, 1));
    const resolved = await availability.resolve(queries);

    expect(recorded.bodies).toHaveLength(1);
    expect(recorded.bodies[0].tiles).toHaveLength(40);
    expect(resolved.size).toBe(40);
    expect(availability.stats.requests).toBe(1);
    expect(availability.stats.addressesQueried).toBe(40);
  });

  it("never exceeds the manifest batch cap, so one call cannot ask about a continent", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 25 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({}, recorded)
    });

    await availability.resolve(Array.from({ length: 120 }, (_, i) => query("buildings", 13, i, 7)));

    expect(recorded.bodies).toHaveLength(5);
    for (const body of recorded.bodies) expect(body.tiles.length).toBeLessThanOrEqual(25);
  });

  it("serves repeat questions from cache instead of re-asking the network", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({ "roads:12/5/5": "READY" }, recorded)
    });

    await availability.resolve([query("roads", 12, 5, 5)]);
    await availability.resolve([query("roads", 12, 5, 5)]);
    await availability.resolve([query("roads", 12, 5, 5)]);

    expect(recorded.bodies).toHaveLength(1);
    expect(availability.stats.cacheHits).toBe(2);
    expect(availability.peek(query("roads", 12, 5, 5))).toBe("READY");
  });

  it("re-asks a pending tile sooner than a READY one, because only pending changes", async () => {
    const recorded: Recorded = { bodies: [] };
    let now = 1_000;
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      readyTtlMs: 600_000,
      pendingTtlMs: 15_000,
      now: () => now,
      fetchImpl: stubFetch({ "roads:12/1/1": "READY", "roads:12/2/2": "BUILDING" }, recorded)
    });

    await availability.resolve([query("roads", 12, 1, 1), query("roads", 12, 2, 2)]);
    expect(recorded.bodies).toHaveLength(1);

    now += 20_000; // past the pending TTL, far short of the READY TTL
    await availability.resolve([query("roads", 12, 1, 1), query("roads", 12, 2, 2)]);

    expect(recorded.bodies).toHaveLength(2);
    // Only the BUILDING address was re-asked.
    expect(recorded.bodies[1].tiles).toEqual([{ kind: "roads", z: 12, x: 2, y: 2 }]);
  });

  it("rejects an answer for a different world revision rather than mixing releases", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({ "roads:12/1/1": "READY" }, recorded, { revision: "jl-other-c9" })
    });

    const resolved = await availability.resolve([query("roads", 12, 1, 1)]);

    expect(resolved.get("roads:12/1/1")).toBe("UNKNOWN");
    expect(availability.peek(query("roads", 12, 1, 1))).toBe("UNKNOWN");
    expect(availability.stats.failures).toBe(1);
  });

  it("reports UNKNOWN rather than inventing a state when the endpoint fails", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({}, recorded, { status: 503 })
    });

    const resolved = await availability.resolve([query("roads", 12, 1, 1)]);

    expect(resolved.get("roads:12/1/1")).toBe("UNKNOWN");
    expect(availability.stats.failures).toBe(1);
  });

  it("expires a stale lease locally so a dead worker does not look like progress", async () => {
    const recorded: Recorded = { bodies: [] };
    let now = 1_000;
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      pendingTtlMs: 1_000_000,
      now: () => now,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        recorded.bodies.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            worldRevision: REVISION,
            tiles: body.tiles.map((tile: object) => ({
              ...tile,
              state: "BUILDING",
              leaseUntil: 5_000
            }))
          })
        } as unknown as Response;
      }) as unknown as typeof fetch
    });

    await availability.resolve([query("roads", 12, 9, 9)]);
    expect(availability.peek(query("roads", 12, 9, 9))).toBe("BUILDING");

    now = 6_000;
    expect(availability.peek(query("roads", 12, 9, 9))).toBe("FAILED_RETRYABLE");
  });

  it("bounds its local cache so a long flight cannot grow it without limit", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 200 },
      worldRevision: REVISION,
      maximumEntries: 64,
      fetchImpl: stubFetch({}, recorded)
    });

    await availability.resolve(Array.from({ length: 400 }, (_, i) => query("roads", 14, i, 3)));

    expect(availability.stats.cachedEntries).toBeLessThanOrEqual(64);
  });

  it("deduplicates identical addresses inside one call", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({}, recorded)
    });

    await availability.resolve([
      query("roads", 12, 1, 1),
      query("roads", 12, 1, 1),
      query("roads", 12, 1, 1)
    ]);

    expect(recorded.bodies[0].tiles).toHaveLength(1);
  });
});

describe("WorldTileAvailability inconsistency handling", () => {
  it("invalidates a stale READY and re-resolves authoritatively", async () => {
    const recorded: Recorded = { bodies: [] };
    // The registry says READY first, then MISSING once the lost object is noticed.
    let state = "READY";
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      readyTtlMs: 600_000,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        recorded.bodies.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            worldRevision: REVISION,
            tiles: body.tiles.map((tile: object) => ({ ...tile, state }))
          })
        } as unknown as Response;
      }) as unknown as typeof fetch
    });

    const q = query("roads", 12, 4, 4);
    expect((await availability.resolve([q])).get("roads:12/4/4")).toBe("READY");
    expect(recorded.bodies).toHaveLength(1);

    // Long READY TTL would normally keep serving the cached answer forever.
    state = "MISSING";
    expect(availability.peek(q)).toBe("READY");

    const reconciled = await availability.reconcileInconsistency(q);

    expect(reconciled).toBe("MISSING");
    expect(recorded.bodies).toHaveLength(2);
    expect(availability.stats.invalidations).toBe(1);
    expect(availability.stats.readyInconsistencies).toBe(1);
  });

  it("invalidate alone forces the next resolve to re-ask", async () => {
    const recorded: Recorded = { bodies: [] };
    const availability = new WorldTileAvailability({
      endpoint: { url: "https://world.test/availability", maximumBatch: 50 },
      worldRevision: REVISION,
      fetchImpl: stubFetch({ "roads:12/8/8": "READY" }, recorded)
    });

    const q = query("roads", 12, 8, 8);
    await availability.resolve([q]);
    await availability.resolve([q]);
    expect(recorded.bodies).toHaveLength(1);

    availability.invalidate(q);
    await availability.resolve([q]);

    expect(recorded.bodies).toHaveLength(2);
    expect(availability.stats.invalidations).toBe(1);
  });
});
