import { describe, expect, it } from "vitest";
import {
  BuildingAdmissionPlanner,
  type BuildingRenderSink
} from "../../src/world/buildings/BuildingAdmissionPlanner";
import type { BuildingChunkDescriptor } from "../../src/world/buildings/BuildingRenderTypes";
import type { BuildingGraphTile, SemanticBuilding } from "../../src/world/buildings";
import type { GroundSource } from "../../src/world/elevation/GroundSource";
import type { TileAddress } from "../../src/world/elevation/ElevationGrid";
import { readUrbanConfig } from "../../src/world/urban/UrbanConfig";

function recordingSink(loads: BuildingChunkDescriptor[] = []): BuildingRenderSink {
  return {
    loadChunk: (descriptor) => loads.push(descriptor),
    unloadChunk: () => undefined,
    setObstruction: () => undefined
  };
}

/** Ground that slopes 1 m per 1e-5 degree eastward and loads only when released. */
function slopingGround() {
  let ready = false;
  let release: () => void = () => undefined;
  const loaded = new Promise<void>((resolve) => {
    release = () => {
      ready = true;
      resolve();
    };
  });
  const ground: GroundSource & { requested: TileAddress[][] } = {
    requested: [],
    sample: (longitude) => (ready ? 100 + (longitude + 74) * 1e5 : undefined),
    areTilesReady: () => ready,
    ensureTiles: (tiles) => {
      ground.requested.push([...tiles]);
      return loaded;
    }
  };
  return { ground, release };
}

function building(id: string): SemanticBuilding {
  // ~17 m wide east-west, so its corners sit ~1.7 m apart in ground height.
  const west = -73.9998;
  const east = -73.9996;
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: west, latitude: 40.7 },
            { longitude: east, latitude: 40.7 },
            { longitude: east, latitude: 40.7001 },
            { longitude: west, latitude: 40.7001 },
            { longitude: west, latitude: 40.7 }
          ]
        }
      ]
    },
    sources: [{ dataset: "Overture", recordId: id }],
    archetype: "residential",
    heightMeters: 20,
    roof: { shape: "flat" },
    semanticConfidence: 1
  };
}

describe("building ground placement", () => {
  it("parks an admission until its ground heights are resident, then grounds on the lowest corner", async () => {
    const loads: BuildingChunkDescriptor[] = [];
    const { ground, release } = slopingGround();
    const renderer = new BuildingAdmissionPlanner(recordingSink(loads), ground, {
      urbanConfig: readUrbanConfig()
    });
    const tile: BuildingGraphTile = { buildings: [building("a"), building("b")], parts: [] };

    renderer.activateTile("t", tile, false);
    expect(loads).toHaveLength(0);
    expect(renderer.deferredAdmissions).toBe(1);
    expect(renderer.lifecycleTelemetry.groundDeferrals).toBe(1);
    expect(ground.requested[0].length).toBeGreaterThan(0);
    expect(renderer.pumpDeferredAdmissions()).toBe(false);

    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(renderer.pumpDeferredAdmissions()).toBe(true);
    expect(renderer.deferredAdmissions).toBe(0);
    const massing = loads.find((descriptor) => descriptor.representationTier === "massing")!;
    expect(massing).toBeDefined();
    // Origin is the footprint centroid; the base must be the west (lowest) corner.
    const originHeight = massing.originHeightMeters;
    const westCorner = 100 + (-73.9998 + 74) * 1e5;
    for (const instance of massing.buildings) {
      expect(originHeight + instance.baseHeightMeters).toBeCloseTo(westCorner, 3);
    }
    renderer.clearAll();
  });

  it("drops a parked admission when its tile is deactivated first", async () => {
    const loads: BuildingChunkDescriptor[] = [];
    const { ground, release } = slopingGround();
    const renderer = new BuildingAdmissionPlanner(recordingSink(loads), ground, {
      urbanConfig: readUrbanConfig()
    });
    renderer.activateTile("t", { buildings: [building("a")], parts: [] }, false);
    renderer.deactivateTile("t");
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(renderer.pumpDeferredAdmissions()).toBe(false);
    expect(loads).toHaveLength(0);
  });
});
