import { describe, expect, it, vi } from "vitest";

import {
  SemanticTileStreamer,
  type SemanticTileStreamerOptions
} from "../../src/world/semantic/SemanticTileStreamer";
import { semanticTileKey, type SemanticTileAddress } from "../../src/world/semantic/SemanticWorld";
import type { WorldTileState } from "../../src/world/semantic/WorldTileState";

const RELEASE = "2026-06-17.0";

function envelope(address: SemanticTileAddress) {
  return {
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind: "roads" as const,
    address,
    overtureRelease: RELEASE,
    generatedAt: "2026-08-17T00:00:00Z",
    features: [{ id: `road-${address.x}-${address.y}` }]
  };
}

/** Counts requests per tile URL and can flip a tile from absent to present. */
function makeOrigin() {
  const served = new Set<string>();
  const requests: string[] = [];
  const fetchImpl = (async (url: string) => {
    requests.push(url);
    const match = /(\d+)\/(\d+)\/(\d+)\.json$/.exec(url);
    const key = match ? `${match[1]}/${match[2]}/${match[3]}` : "";
    if (!served.has(key)) {
      return { ok: false, status: 404, headers: new Headers() } as unknown as Response;
    }
    const [z, x, y] = key.split("/").map(Number);
    const body = JSON.stringify(envelope({ z, x, y }));
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      arrayBuffer: async () => new TextEncoder().encode(body).buffer
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { served, requests, fetchImpl };
}

type Feature = { id: string };

function streamerFor(
  origin: ReturnType<typeof makeOrigin>,
  overrides: Partial<SemanticTileStreamerOptions<Feature>> = {}
) {
  return new SemanticTileStreamer<Feature>({
    kind: "roads",
    endpoint: { template: "roads/{z}/{x}/{y}.json", format: "json" },
    overtureRelease: RELEASE,
    availableLevels: [12],
    maximumConcurrentRequests: 8,
    maximumActivationsPerUpdate: 8,
    fetchImpl: origin.fetchImpl,
    ...overrides
  });
}

const position = [{ latitude: 51.5, longitude: -0.12, radiusMeters: 4_000 }];

describe("semantic tile coverage modes", () => {
  it("negative-caches a 404 forever for an indexed static pack", async () => {
    const origin = makeOrigin();
    const streamer = streamerFor(origin);

    for (let tick = 0; tick < 6; tick += 1) {
      streamer.update(position, 20, 0);
      await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    }

    // One probe per address, then never again: the manifest is authoritative.
    const unique = new Set(origin.requests);
    expect(origin.requests.length).toBe(unique.size);
    expect(streamer.stats.negativeCachedTiles).toBeGreaterThan(0);
    expect(streamer.stats.lazyMisses).toBe(0);
    streamer.destroy();
  });

  it("treats a 404 as not-yet-compiled under global coverage and retries with backoff", async () => {
    const origin = makeOrigin();
    const onLazyMiss = vi.fn();
    // The implementation floors the retry base at 250 ms on purpose, so a
    // configured value below that is deliberately ignored.
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      lazyRetryBaseMs: 250,
      lazyRetryMaximumMs: 300,
      onLazyMiss
    });

    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));

    expect(streamer.stats.lazyMisses).toBeGreaterThan(0);
    expect(streamer.stats.lazyPending).toBeGreaterThan(0);
    // Absence is never permanent under lazy coverage.
    expect(streamer.stats.negativeCachedTiles).toBe(0);
    // The warm signal fires once per address, not once per retry.
    expect(onLazyMiss).toHaveBeenCalled();
    const firstCallCount = onLazyMiss.mock.calls.length;

    const before = origin.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 320));
    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));

    expect(origin.requests.length).toBeGreaterThan(before);
    expect(onLazyMiss.mock.calls.length).toBe(firstCallCount);
    streamer.destroy();
  });

  it("does not retry a lazily absent tile on every update", async () => {
    const origin = makeOrigin();
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      lazyRetryBaseMs: 30_000,
      lazyRetryMaximumMs: 60_000
    });

    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    const afterFirst = origin.requests.length;

    for (let tick = 0; tick < 10; tick += 1) {
      streamer.update(position, 20, 0);
      await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    }

    // Backoff has not elapsed, so no further network traffic at all.
    expect(origin.requests.length).toBe(afterFirst);
    streamer.destroy();
  });

  it("picks the tile up once the server has compiled it, and clears its backoff", async () => {
    const origin = makeOrigin();
    const activated: string[] = [];
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      lazyRetryBaseMs: 250,
      lazyRetryMaximumMs: 300,
      onActivate: (tile) => activated.push(`${tile.address.z}/${tile.address.x}/${tile.address.y}`)
    });

    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    expect(activated).toHaveLength(0);

    // The server finishes compiling every address the client asked for.
    for (const url of [...new Set(origin.requests)]) {
      const match = /(\d+)\/(\d+)\/(\d+)\.json$/.exec(url);
      if (match) origin.served.add(`${match[1]}/${match[2]}/${match[3]}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 320));
    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.stats.loaded).toBeGreaterThan(0));
    streamer.update(position, 20, 0);

    expect(activated.length).toBeGreaterThan(0);
    expect(streamer.stats.lazyPending).toBe(0);
    streamer.destroy();
  });

  it("keeps honouring the resident-tile cap under lazy coverage", async () => {
    const origin = makeOrigin();
    // Serve a wide area so many addresses resolve.
    for (let x = 2040; x < 2060; x += 1) {
      for (let y = 1360; y < 1380; y += 1) origin.served.add(`12/${x}/${y}`);
    }
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      maximumResidentTiles: 6,
      availableLevels: [12]
    });

    for (let tick = 0; tick < 5; tick += 1) {
      streamer.update([{ latitude: 51.5 + tick * 0.05, longitude: -0.12, radiusMeters: 6_000 }], 20, 1);
      await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    }

    expect(streamer.stats.loaded).toBeLessThanOrEqual(6);
    streamer.destroy();
  });
});

describe("tile state suppresses object polling", () => {
  it("does not touch the object endpoint while the registry says not-ready", async () => {
    const origin = makeOrigin();
    let state: WorldTileState = "MISSING";
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      lazyRetryBaseMs: 250,
      lazyRetryMaximumMs: 300,
      tileState: () => state
    });

    // Many updates across a span far longer than the lazy backoff.
    for (const next of ["MISSING", "QUEUED", "BUILDING"] as const) {
      state = next;
      for (let tick = 0; tick < 4; tick += 1) {
        streamer.update(position, 20, 0);
        await new Promise((resolve) => setTimeout(resolve, 90));
      }
    }

    // Status polling is the availability endpoint's job; the CDN is left alone.
    expect(origin.requests).toHaveLength(0);
    expect(streamer.stats.stateSuppressed).toBeGreaterThan(0);
    streamer.destroy();
  });

  it("fetches as soon as the registry reports READY", async () => {
    const origin = makeOrigin();
    let state: WorldTileState = "BUILDING";
    const activated: string[] = [];
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      tileState: () => state,
      onActivate: (tile) => activated.push(semanticTileKey(tile.address))
    });

    streamer.update(position, 20, 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(origin.requests).toHaveLength(0);

    // The compiler published it and the registry now advertises it.
    for (let x = 2040; x < 2060; x += 1) {
      for (let y = 1360; y < 1380; y += 1) origin.served.add(`12/${x}/${y}`);
    }
    state = "READY";

    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.stats.loaded).toBeGreaterThan(0));
    streamer.update(position, 20, 0);

    expect(origin.requests.length).toBeGreaterThan(0);
    expect(activated.length).toBeGreaterThan(0);
    streamer.destroy();
  });

  it("still fetches when state is UNKNOWN, so a failed availability endpoint cannot stall the world", async () => {
    const origin = makeOrigin();
    for (let x = 2040; x < 2060; x += 1) {
      for (let y = 1360; y < 1380; y += 1) origin.served.add(`12/${x}/${y}`);
    }
    const streamer = streamerFor(origin, {
      coverageMode: "global-addressable",
      tileState: () => "UNKNOWN"
    });

    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.stats.loaded).toBeGreaterThan(0));

    expect(origin.requests.length).toBeGreaterThan(0);
    streamer.destroy();
  });

  it("never requests a terminally failed or unsupported address", async () => {
    for (const state of ["FAILED_PERMANENT", "UNSUPPORTED"] as const) {
      const origin = makeOrigin();
      const streamer = streamerFor(origin, {
        coverageMode: "global-addressable",
        tileState: () => state
      });
      streamer.update(position, 20, 0);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(origin.requests, state).toHaveLength(0);
      streamer.destroy();
    }
  });

  it("leaves indexed-static behaviour untouched when no oracle is attached", async () => {
    const origin = makeOrigin();
    const streamer = streamerFor(origin);
    streamer.update(position, 20, 0);
    await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    // Without an oracle the streamer still probes exactly once, as before.
    expect(origin.requests.length).toBeGreaterThan(0);
    expect(streamer.stats.stateSuppressed).toBe(0);
    streamer.destroy();
  });
});
