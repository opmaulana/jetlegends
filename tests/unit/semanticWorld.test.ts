import { describe, expect, it } from "vitest";
import {
  JET_LEGENDS_SEMANTIC_SCHEMA_VERSION,
  SEMANTIC_TILE_FORMAT_VERSION,
  SemanticTileCodec,
  SemanticTileStreamer,
  assertCompatibleManifest,
  neighboringTiles,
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
});
