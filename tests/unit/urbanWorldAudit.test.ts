import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error executable world-audit module intentionally has no declaration bundle
import { auditUrbanManifest } from "../../scripts/world/analyze-urban-world.mjs";
// @ts-expect-error server-side world codec intentionally has no declaration bundle
import { encodeSemanticTile } from "../../scripts/world/jlst.mjs";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("urban world audit", () => {
  it("reports deterministic authority, metadata, geometry, parts, and descriptor retention", async () => {
    const root = await mkdtemp(join(tmpdir(), "jl-urban-audit-"));
    temporaryDirectories.push(root);
    const buildingDirectory = join(root, "buildings", "13", "1");
    await mkdir(buildingDirectory, { recursive: true });
    const manifestPath = join(root, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        tileFormatVersion: 1,
        overtureRelease: "2026-07-22.0",
        coverageMode: "global-addressable",
        buildings: { template: "buildings/{z}/{x}/{y}.jlst", format: "jlst" }
      })
    );
    const building = {
      id: "stable-building",
      name: "Named Building",
      class: "office",
      height: 90,
      numFloors: 24,
      authoritative: true,
      source: [{ dataset: "OpenStreetMap", recordId: "w1" }],
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 51],
            [0.001, 51],
            [0.001, 51.001],
            [0, 51.001],
            [0, 51]
          ]
        ]
      },
      parts: [
        {
          id: "part-1",
          buildingId: "stable-building",
          height: 30,
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 51],
                [0.0005, 51],
                [0.0005, 51.0005],
                [0, 51.0005],
                [0, 51]
              ]
            ]
          }
        }
      ],
      urban: {
        descriptorVersion: 1,
        morphology: "office-tower",
        archetype: "setback-tower"
      }
    };
    const bytes = encodeSemanticTile({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "buildings",
      address: { z: 13, x: 1, y: 2 },
      overtureRelease: "2026-07-22.0",
      generatedAt: "2026-08-17T00:00:00Z",
      features: [building, { ...building, authoritative: false }]
    });
    await writeFile(join(buildingDirectory, "2.jlst"), bytes);

    const first = await auditUrbanManifest(manifestPath);
    const second = await auditUrbanManifest(manifestPath);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      status: "OK",
      buildingTiles: 1,
      featureCopies: 2,
      uniqueIds: 1,
      authoritative: 1,
      coverage: 1,
      duplicateAuthoritativeIds: 0,
      metadata: {
        names: { count: 2, percent: 100 },
        heights: { count: 2, percent: 100 }
      },
      parts: { parents: 2, count: 2 },
      compiledUrban: { descriptors: 2, landmarks: 0 }
    });
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);

    const mirror = await mkdtemp(join(tmpdir(), "jl-urban-audit-mirror-"));
    temporaryDirectories.push(mirror);
    await mkdir(join(mirror, "buildings", "13", "1"), { recursive: true });
    const mirrorManifest = join(mirror, "manifest.json");
    await writeFile(mirrorManifest, await readFile(manifestPath));
    await writeFile(join(mirror, "buildings", "13", "1", "2.jlst"), bytes);
    expect((await auditUrbanManifest(mirrorManifest)).digest).toBe(first.digest);
  });

  it("counts the separate part arrays used by regional graph-tile envelopes", async () => {
    const root = await mkdtemp(join(tmpdir(), "jl-urban-audit-regional-"));
    temporaryDirectories.push(root);
    const buildingDirectory = join(root, "buildings", "13", "1");
    await mkdir(buildingDirectory, { recursive: true });
    const manifestPath = join(root, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        tileFormatVersion: 1,
        overtureRelease: "2026-06-17.0",
        buildings: { template: "buildings/{z}/{x}/{y}.jlst", format: "jlst" }
      })
    );
    const footprint = {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: 0, latitude: 51 },
            { longitude: 0.001, latitude: 51 },
            { longitude: 0.001, latitude: 51.001 },
            { longitude: 0, latitude: 51.001 },
            { longitude: 0, latitude: 51 }
          ]
        }
      ]
    };
    const bytes = encodeSemanticTile({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "buildings",
      address: { z: 13, x: 1, y: 2 },
      overtureRelease: "2026-06-17.0",
      generatedAt: "2026-08-17T00:00:00Z",
      features: [
        {
          buildings: [{ id: "parent", footprint, sources: [] }],
          parts: [{ id: "part", buildingId: "parent", footprint, sources: [] }]
        }
      ]
    });
    await writeFile(join(buildingDirectory, "2.jlst"), bytes);
    expect(await auditUrbanManifest(manifestPath)).toMatchObject({
      featureCopies: 1,
      parts: { count: 1, parents: 1, orphan: 0 }
    });
  });

  it("distinguishes an unavailable region from a real zero count", async () => {
    const report = await auditUrbanManifest(join(tmpdir(), "jl-does-not-exist", "manifest.json"));
    expect(report.status).toBe("UNAVAILABLE");
    expect(report).not.toHaveProperty("featureCopies", 0);
  });
});
