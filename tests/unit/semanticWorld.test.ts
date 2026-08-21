import { describe, expect, it, vi } from "vitest";
import {
  JET_LEGENDS_SEMANTIC_SCHEMA_VERSION,
  SEMANTIC_TILE_FORMAT_VERSION,
  SemanticTileCodec,
  SemanticTileStreamer,
  assertCompatibleManifest,
  geodesicDistanceMeters,
  neighboringTiles,
  semanticTileIntersectsRadius,
  semanticTileKey,
  semanticTileUrl,
  webMercatorTileFor,
  type SemanticTileEnvelope,
  type SemanticWorldManifest
} from "../../src/world/semantic";

const manifest: SemanticWorldManifest = {
  schemaVersion: 1,
  tileFormatVersion: 1,
  overtureRelease: "2026-06-17.0",
  overtureSchemaVersion: "v1.17.0",
  generatedAt: "2026-08-11T00:00:00.000Z",
  tileAddressing: "web-mercator-zxy",
  availableLevels: [10],
  themes: ["transportation", "buildings"],
  roads: { template: "roads/{z}/{x}/{y}.jlst", format: "jlst" },
  buildings: { template: "buildings/{z}/{x}/{y}.jlst", format: "jlst" },
  attribution: ["© Overture Maps Foundation"]
};

describe("semantic world contract", () => {
  it("accepts only a concrete, compatible manifest", () => {
    expect(() => assertCompatibleManifest(manifest)).not.toThrow();
    expect(() => assertCompatibleManifest({ ...manifest, overtureRelease: "latest" })).toThrow(
      /concrete/
    );
    expect(() => assertCompatibleManifest({ ...manifest, schemaVersion: 99 })).toThrow(
      /Unsupported/
    );
  });

  it("uses the same Web Mercator z/x/y address convention as imagery", () => {
    expect(webMercatorTileFor(40.7128, -74.006, 10)).toEqual({ z: 10, x: 301, y: 385 });
    expect(semanticTileKey(webMercatorTileFor(40.7128, -74.006, 10))).toBe("10/301/385");
    expect(neighboringTiles({ z: 10, x: 301, y: 385 }, 1)).toHaveLength(9);
  });

  it("selects adaptive leaves by a real geodesic radius instead of a fixed tile square", () => {
    const manhattan = webMercatorTileFor(40.7128, -74.006, 14);
    const losAngeles = webMercatorTileFor(34.0522, -118.2437, 14);
    expect(semanticTileIntersectsRadius(manhattan, 40.7128, -74.006, 0)).toBe(true);
    expect(semanticTileIntersectsRadius(losAngeles, 40.7128, -74.006, 220_000)).toBe(false);
    expect(geodesicDistanceMeters(40.7128, -74.006, 34.0522, -118.2437)).toBeGreaterThan(3_900_000);
  });

  it("requests only indexed adaptive leaves intersecting aircraft and predicted probes", () => {
    const requested: string[] = [];
    const manhattan = webMercatorTileFor(40.7128, -74.006, 14);
    const nearby = { ...manhattan, x: manhattan.x + 1 };
    const losAngeles = webMercatorTileFor(34.0522, -118.2437, 14);
    const streamer = new SemanticTileStreamer<{ id: string }>({
      kind: "buildings",
      endpoint: { template: "/buildings/{z}/{x}/{y}.jlst", format: "jlst" },
      overtureRelease: manifest.overtureRelease,
      availableLevels: [11, 14],
      indexedAddresses: [manhattan, nearby, losAngeles],
      maximumConcurrentRequests: 8,
      fetchImpl: async (input) => {
        requested.push(String(input));
        return new Response(null, { status: 404 });
      }
    });

    streamer.update(
      [
        { latitude: 40.7128, longitude: -74.006, radiusMeters: 220_000 },
        { latitude: 34.0522, longitude: -118.2437, radiusMeters: 0, priority: 1 }
      ],
      17.3
    );

    expect(requested).toEqual(
      expect.arrayContaining([
        semanticTileUrl({ template: "/buildings/{z}/{x}/{y}.jlst", format: "jlst" }, manhattan),
        semanticTileUrl({ template: "/buildings/{z}/{x}/{y}.jlst", format: "jlst" }, nearby),
        semanticTileUrl({ template: "/buildings/{z}/{x}/{y}.jlst", format: "jlst" }, losAngeles)
      ])
    );
    expect(streamer.stats.expectedTiles).toBe(3);
    expect(streamer.stats.targetRadiusMeters).toBe(220_000);
    streamer.destroy();
  });

  it("treats a present empty index as authoritative instead of probing missing layers", () => {
    let requests = 0;
    const streamer = new SemanticTileStreamer<{ id: string }>({
      kind: "roads",
      endpoint: { template: "/roads/{z}/{x}/{y}.json", format: "json" },
      overtureRelease: "external-hydrology-v1",
      availableLevels: [8],
      indexedAddresses: [],
      fetchImpl: async () => {
        requests += 1;
        return new Response(null, { status: 404 });
      }
    });
    streamer.update([{ latitude: 35, longitude: -90, radiusMeters: 220_000 }], 20);
    expect(requests).toBe(0);
    expect(streamer.stats.expectedTiles).toBe(0);
    streamer.destroy();
  });

  it("substitutes URL-encoded manifest template tokens", () => {
    expect(
      semanticTileUrl(
        {
          template: "https://world.test/roads/%7Bz%7D/%7Bx%7D/%7By%7D.jlst",
          format: "jlst"
        },
        { z: 14, x: 4825, y: 6157 }
      )
    ).toBe("https://world.test/roads/14/4825/6157.jlst");
  });

  it("encodes deterministic, forward-checkable worker payloads", () => {
    const tile: SemanticTileEnvelope<{ id: string }> = {
      schemaVersion: JET_LEGENDS_SEMANTIC_SCHEMA_VERSION,
      tileFormatVersion: SEMANTIC_TILE_FORMAT_VERSION,
      kind: "roads",
      address: { z: 10, x: 301, y: 385 },
      overtureRelease: "2026-06-17.0",
      generatedAt: "2026-08-11T00:00:00.000Z",
      features: [{ id: "gers-stable-id" }]
    };
    const first = SemanticTileCodec.encode(tile);
    const second = SemanticTileCodec.encode({ ...tile, address: { y: 385, x: 301, z: 10 } });
    expect(first).toEqual(second);
    expect(new TextDecoder().decode(first.slice(0, 4))).toBe("JLST");
    expect(SemanticTileCodec.decode(first, "roads")).toEqual(tile);
    expect(() => SemanticTileCodec.decode(first, "buildings")).toThrow(/Expected/);
  });

  it("treats a development server SPA fallback as an absent static tile", async () => {
    let requests = 0;
    const streamer = new SemanticTileStreamer<{ id: string }>({
      kind: "roads",
      endpoint: { template: "/roads/{z}/{x}/{y}.jlst", format: "jlst" },
      overtureRelease: manifest.overtureRelease,
      availableLevels: [10],
      fetchImpl: async () => {
        requests += 1;
        return new Response("<!doctype html><title>Jet Legends</title>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" }
        });
      }
    });

    streamer.update([{ latitude: 40.7128, longitude: -74.006 }], 17.3, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    streamer.update([{ latitude: 40.7128, longitude: -74.006 }], 17.3, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests).toBe(1);
    expect(streamer.stats.failed).toBe(0);
    streamer.destroy();
  });

  it("keeps the aircraft residency disk bounded when predicted samples prefetch", () => {
    let requests = 0;
    const streamer = new SemanticTileStreamer<{ id: string }>({
      kind: "roads",
      endpoint: { template: "/roads/{z}/{x}/{y}.jlst", format: "jlst" },
      overtureRelease: manifest.overtureRelease,
      availableLevels: [10],
      maximumConcurrentRequests: 64,
      fetchImpl: async () => {
        requests += 1;
        return new Response(null, { status: 404 });
      }
    });

    streamer.update(
      [
        { latitude: 40.7128, longitude: -74.006, radius: 2 },
        { latitude: 34.0522, longitude: -118.2437, radius: 0 }
      ],
      17.3,
      2
    );

    // 5×5 circular aircraft neighbourhood plus one predicted centre tile.
    expect(requests).toBe(26);
    streamer.destroy();
  });

  it("attributes fetch, decode, adaptation, activation, and deactivation cumulatively", async () => {
    const address = webMercatorTileFor(40.7128, -74.006, 10);
    const envelope: SemanticTileEnvelope<{ id: string }> = {
      schemaVersion: JET_LEGENDS_SEMANTIC_SCHEMA_VERSION,
      tileFormatVersion: SEMANTIC_TILE_FORMAT_VERSION,
      kind: "roads",
      address,
      overtureRelease: manifest.overtureRelease,
      generatedAt: "2026-08-20T00:00:00.000Z",
      features: [{ id: "raw-road" }]
    };
    let clock = 0;
    const activated: string[] = [];
    const deactivated: string[] = [];
    const streamer = new SemanticTileStreamer<{ id: string }>({
      kind: "roads",
      endpoint: { template: "/roads/{z}/{x}/{y}.json", format: "json" },
      overtureRelease: manifest.overtureRelease,
      availableLevels: [10],
      indexedAddresses: [address],
      now: () => ++clock,
      fetchImpl: async () =>
        new Response(JSON.stringify(envelope), {
          status: 200,
          headers: { "content-type": "application/json" }
        }),
      adaptEnvelope: (decoded) =>
        decoded.features.map((feature) => ({ id: `${(feature as { id: string }).id}-adapted` })),
      onActivate: (tile) => activated.push(tile.features[0]?.id ?? ""),
      onDeactivate: (tile) => deactivated.push(tile.features[0]?.id ?? "")
    });

    streamer.update([{ latitude: 40.7128, longitude: -74.006, radiusMeters: 0 }], 17.3);
    await vi.waitFor(() => expect(streamer.queueDepth.pending).toBe(0));
    streamer.update([{ latitude: 40.7128, longitude: -74.006, radiusMeters: 0 }], 17.3);

    expect(activated).toEqual(["raw-road-adapted"]);
    const active = streamer.lifecycleTelemetry;
    for (const phase of ["fetch", "decode", "adapt", "activation"] as const) {
      expect(active[phase].count).toBe(1);
      expect(active[phase].lastMs).toBeGreaterThan(0);
      expect(active[phase].totalMs).toBe(active[phase].lastMs);
      expect(active[phase].maxMs).toBe(active[phase].lastMs);
    }
    expect(active.deactivation.count).toBe(0);
    expect(streamer.stats.fetchMaxMs).toBe(active.fetch.maxMs);
    expect(streamer.stats.decodeMaxMs).toBe(active.decode.maxMs);
    expect(streamer.stats.activationMaxMs).toBe(active.activation.maxMs);

    // A snapshot is detached from the streamer's counters.
    active.fetch.count = 99;
    expect(streamer.lifecycleTelemetry.fetch.count).toBe(1);

    streamer.update([{ latitude: 34.0522, longitude: -118.2437, radiusMeters: 0 }], 17.3);
    expect(deactivated).toEqual(["raw-road-adapted"]);
    expect(streamer.lifecycleTelemetry.deactivation).toMatchObject({
      count: 1,
      lastMs: expect.any(Number),
      totalMs: expect.any(Number),
      maxMs: expect.any(Number)
    });
    expect(streamer.lifecycleTelemetry.deactivation.totalMs).toBeGreaterThan(0);
    streamer.destroy();
  });
});
