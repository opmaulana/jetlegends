import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

function firstTile(root: string, kind: "hydroRivers" | "hydroLakes") {
  const z = readdirSync(join(root, kind))[0];
  const x = readdirSync(join(root, kind, z))[0];
  const y = readdirSync(join(root, kind, z, x))[0];
  return JSON.parse(readFileSync(join(root, kind, z, x, y), "utf8"));
}

describe("production hydro import contracts", () => {
  it("streams fixture sources through bounded production reports and one shared release", () => {
    const root = mkdtempSync(join(tmpdir(), "jl-hydro-production-test-"));
    try {
      execFileSync(process.execPath, [resolve("scripts/hydrology/import-hydrorivers.mjs")], {
        env: {
          ...process.env,
          HYDRORIVERS_SOURCE: resolve("scripts/hydrology/fixtures/hydrorivers.geojson"),
          HYDRO_OUTPUT_ROOT: root,
          HYDRO_BOUNDS: "-1,-1,1,1",
          HYDRO_RELEASE: "hydro-test-v1"
        }
      });
      execFileSync(process.execPath, [resolve("scripts/hydrology/import-hydrolakes.mjs")], {
        env: {
          ...process.env,
          HYDROLAKES_SOURCE: resolve("scripts/hydrology/fixtures/hydrolakes.geojson"),
          HYDRO_OUTPUT_ROOT: root,
          HYDRO_BOUNDS: "-75,40,-73,42",
          HYDRO_RELEASE: "hydro-test-v1"
        }
      });

      const rivers = firstTile(root, "hydroRivers");
      const lakes = firstTile(root, "hydroLakes");
      expect(rivers.overtureRelease).toBe("hydro-test-v1");
      expect(rivers.features[0].reaches[0]).toMatchObject({
        id: "hydrorivers:101",
        downstreamReachId: "hydrorivers:102",
        sourceConfidence: 1
      });
      expect(lakes.overtureRelease).toBe("hydro-test-v1");
      expect(lakes.features[0].lakes[0]).toMatchObject({
        id: "hydrolakes:42",
        grandDatabaseId: 7
      });
      expect(lakes.features[0].lakes[0]).not.toHaveProperty("basinId");
      expect(JSON.parse(readFileSync(join(root, "hydrorivers-import-report.json"), "utf8"))).toMatchObject({
        featureCount: 2,
        selectedFeatureCount: 2,
        bounds: [-1, -1, 1, 1]
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
