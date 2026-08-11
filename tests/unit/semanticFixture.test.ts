import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("checked-in semantic fixtures", () => {
  it("record a concrete release, provenance and validated feature counts", async () => {
    const manifest = JSON.parse(
      await readFile(resolve("public/data/semantic/manifest.json"), "utf8")
    );
    const report = JSON.parse(
      await readFile(resolve("public/data/semantic/validation-report.json"), "utf8")
    );
    expect(manifest.overtureRelease).toBe("2026-06-17.0");
    expect(manifest.overtureRelease).not.toBe("latest");
    expect(manifest.attribution).toContain("© Overture Maps Foundation");
    expect(manifest.sourceAttribution.OpenStreetMap).toContain("© OpenStreetMap contributors");
    expect(report.normalized).toEqual({ roads: 7, connectors: 13, buildings: 7, parts: 2 });
    expect(report.skipped).toEqual({ skippedRoads: 0, skippedBuildings: 0, skippedParts: 0 });
  });

  it("retains connector topology, bridge/tunnel levels, arbitrary footprints and parts", async () => {
    const roadTiles = await Promise.all(
      [384, 385].map(async (y) =>
        JSON.parse(await readFile(resolve(`public/data/semantic/roads/10/301/${y}.json`), "utf8"))
      )
    );
    const buildingTiles = await Promise.all(
      [384, 385].map(async (y) =>
        JSON.parse(
          await readFile(resolve(`public/data/semantic/buildings/10/301/${y}.json`), "utf8")
        )
      )
    );
    const roadFeatures = roadTiles.flatMap((tile) => tile.features[0].segments);
    expect(
      roadFeatures.find((road: { id: string }) => road.id.endsWith("nyc-overpass")).flagRules[0]
        .value
    ).toContain("bridge");
    expect(
      roadFeatures.find((road: { id: string }) => road.id.endsWith("nyc-tunnel")).levelRules[0]
        .value
    ).toBe(-1);
    const graph = {
      buildings: buildingTiles.flatMap((tile) => tile.features[0].buildings),
      parts: buildingTiles.flatMap((tile) => tile.features[0].parts)
    };
    expect(
      graph.buildings.some(
        (feature: { footprint: { polygons: { holes?: unknown[] }[] } }) =>
          feature.footprint.polygons[0].holes?.length
      )
    ).toBe(true);
    expect(graph.parts).toHaveLength(2);
    expect(
      graph.parts.some((part: { minHeightMeters?: number }) => part.minHeightMeters === 14)
    ).toBe(true);
  });
});
