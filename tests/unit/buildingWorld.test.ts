import { afterEach, describe, expect, it, vi } from "vitest";
import { BuildingWorldHost, WorkerGround } from "../../src/world/buildings/BuildingWorldHost";
import type { BuildingWorldEvent } from "../../src/world/buildings/BuildingWorldProtocol";
import type { BuildingLayerState } from "../../src/world/buildings/BuildingPipeline";
import type { SemanticBuilding } from "../../src/world/buildings/BuildingGraph";
import type { SemanticWorldManifest } from "../../src/world/semantic/SemanticWorld";
import {
  geographicTileFor,
  geographicTileRectangle,
  type ElevationGrid,
  type TileAddress
} from "../../src/world/elevation/ElevationGrid";
import { readUrbanConfig } from "../../src/world/urban/UrbanConfig";

const ORIGIN = { latitude: 40.758, longitude: -73.985 };
const LEVEL = 15;
const RELEASE = "2026-06-17.0";
const GROUND = 12;
const GLB_MAGIC = 0x46546c67;

function mercatorTile(latitude: number, longitude: number, z: number) {
  const count = 2 ** z;
  const sin = Math.sin((latitude * Math.PI) / 180);
  return {
    z,
    x: Math.floor(((longitude + 180) / 360) * count),
    y: Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * count)
  };
}

const TILE = mercatorTile(ORIGIN.latitude, ORIGIN.longitude, LEVEL);

function building(index: number, heightMeters: number): SemanticBuilding {
  const west = ORIGIN.longitude + (index % 6) * 0.0004;
  const south = ORIGIN.latitude + Math.floor(index / 6) * 0.0003;
  return {
    id: `overture:building:${index}`,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: west, latitude: south },
            { longitude: west + 0.0002, latitude: south },
            { longitude: west + 0.0002, latitude: south + 0.00015 },
            { longitude: west, latitude: south + 0.00015 },
            { longitude: west, latitude: south }
          ]
        }
      ]
    },
    sources: [{ dataset: "Overture", recordId: `${index}` }],
    archetype: "office",
    heightMeters,
    roof: { shape: "flat" },
    semanticConfidence: 1
  };
}

/** Twenty-four buildings; one is tall enough to carry obstruction lights. */
const BUILDINGS = Array.from({ length: 24 }, (_, index) =>
  building(index, index === 7 ? 320 : 30 + index)
);

function manifest(): SemanticWorldManifest {
  return {
    schemaVersion: 1,
    tileFormatVersion: 1,
    overtureRelease: RELEASE,
    overtureSchemaVersion: "v1.17.0",
    generatedAt: "2026-06-17T00:00:00Z",
    tileAddressing: "web-mercator-zxy",
    availableLevels: [LEVEL],
    themes: ["transportation", "buildings"],
    roads: { template: "https://world.test/roads/{z}/{x}/{y}.json", format: "json" },
    buildings: { template: "https://world.test/buildings/{z}/{x}/{y}.json", format: "json" },
    attribution: ["© Overture Maps Foundation"],
    tileIndex: { buildings: [TILE], roads: [] }
  };
}

function stubTiles(): { requests: string[] } {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(String(url));
    if (!String(url).includes(`/buildings/${TILE.z}/${TILE.x}/${TILE.y}.json`)) {
      return new Response("", { status: 404 });
    }
    return new Response(
      JSON.stringify({
        schemaVersion: 1,
        tileFormatVersion: 1,
        kind: "buildings",
        address: TILE,
        overtureRelease: RELEASE,
        generatedAt: "2026-06-17T00:00:00Z",
        features: [{ buildings: BUILDINGS, parts: [] }]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  });
  return { requests };
}

function flatGrid(tile: TileAddress): ElevationGrid {
  return {
    tile,
    rectangle: geographicTileRectangle(tile),
    posts: 2,
    heights: new Float32Array(4).fill(GROUND),
    minimumHeight: GROUND,
    maximumHeight: GROUND
  };
}

const ALL_LAYERS: BuildingLayerState = {
  overtureBuildings: true,
  buildingMassing: true,
  buildingStructural: true,
  buildingFull: true,
  buildingObstruction: true
};

/** A worker host driven like the render thread drives it, ground answered on request. */
function world(options: { uploadBacklog?: number } = {}) {
  const events: BuildingWorldEvent[] = [];
  // Each tick advances the worker's clock 100 ms, so rate-limited telemetry flows.
  let clock = 0;
  const transferred: Transferable[] = [];
  const host = new BuildingWorldHost(
    (batch, transfer) => {
      events.push(...batch.events);
      transferred.push(...transfer);
    },
    () => clock
  );
  host.handle({
    type: "configure",
    config: {
      manifest: manifest(),
      urbanConfig: readUrbanConfig({ VITE_URBAN_MODE: "legacy" }),
      osmTilesetPresent: false,
      isolation: {
        renderingSuppressed: false,
        drawSuppressed: false,
        massingOnly: false,
        buildingsUnstreamed: false,
        inert: false
      }
    },
    storage: {}
  });
  let tick = 0;
  const step = async (backlog = options.uploadBacklog ?? 0) => {
    tick += 1;
    clock += 100;
    host.handle({
      type: "frame",
      tick,
      budgetMs: 200,
      frame: {
        positions: [
          {
            latitude: ORIGIN.latitude,
            longitude: ORIGIN.longitude,
            priority: 0,
            radius: 2,
            radiusMeters: 220_000
          }
        ],
        groundMetresPerPixel: 1,
        radius: 2,
        caps: {
          maxMassingInstances: 40_000,
          maxStructuralBuildings: 4_000,
          maxFullBuildings: 1_000,
          maxBuildingVertices: 3_000_000
        },
        uploadBacklog: backlog
      }
    });
    for (const event of events.splice(0)) {
      handled.push(event);
      if (event.type === "ground:ensure") {
        host.handle({ type: "elevation:put", grids: event.tiles.map(flatGrid) });
        host.handle({ type: "ground:settled", tiles: event.tiles });
      }
    }
    for (const event of events.splice(0)) handled.push(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const handled: BuildingWorldEvent[] = [];
  const run = async (until: () => boolean, maximumTicks = 60) => {
    for (let index = 0; index < maximumTicks && !until(); index += 1) await step();
  };
  const of = <T extends BuildingWorldEvent["type"]>(type: T) =>
    handled.filter(
      (event): event is Extract<BuildingWorldEvent, { type: T }> => event.type === type
    );
  /** Send one command and collect what it emitted. */
  const send = (command: Parameters<BuildingWorldHost["handle"]>[0]) => {
    host.handle(command);
    handled.push(...events.splice(0));
  };
  return { host, step, run, handled, of, send, transferred };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("building world worker", () => {
  it("streams, grounds and admits a tile, building every chunk's GLB off the render thread", async () => {
    const { requests } = stubTiles();
    const { run, of, transferred } = world();
    await run(() => of("chunk").length >= 3);

    expect(requests.some((url) => url.includes("/buildings/"))).toBe(true);
    expect(of("error")).toEqual([]);
    expect(of("ground:ensure").length).toBeGreaterThan(0);
    const chunks = of("chunk").map((event) => event.chunk);
    const tiers = new Set(chunks.map((chunk) => chunk.tier));
    expect(tiers).toEqual(new Set(["massing", "structural", "full"]));
    for (const chunk of chunks) {
      expect(new DataView(chunk.glb).getUint32(0, true)).toBe(GLB_MAGIC);
      expect(chunk.metrics.glbBytes).toBe(chunk.glb.byteLength);
      expect(chunk.originHeightMeters).toBeCloseTo(GROUND, 5);
    }
    const massing = chunks.find((chunk) => chunk.tier === "massing")!;
    expect(massing.metrics.instances).toBe(BUILDINGS.length);

    // The 320 m tower carries three flashing obstruction lights above its roof.
    const lights = of("obstruction").at(-1)?.lights;
    expect(lights?.count).toBe(3);
    expect(lights!.positions[2]).toBeCloseTo(GROUND + 320 + 1.5, 3);

    // Geometry crosses threads by transfer, never by copy.
    for (const chunk of chunks) expect(transferred).toContain(chunk.glb);
    expect(transferred).toContain(lights!.positions.buffer);
    expect(transferred).toContain(lights!.profiles.buffer);

    // Every tick is acknowledged, and a telemetry snapshot reports the world.
    expect(of("tick").length).toBeGreaterThan(0);
    await run(() => of("telemetry").some((event) => event.telemetry.pipeline.buildingCount > 0));
    const telemetry = of("telemetry").at(-1)!.telemetry;
    expect(telemetry.pipeline.buildingCount).toBe(BUILDINGS.length);
    expect(telemetry.pipeline.planner.massingInstances).toBe(BUILDINGS.length);
    expect(telemetry.chunksBuilt).toBe(chunks.length);
  });

  it("holds admissions while the render thread's upload backlog is deep", async () => {
    stubTiles();
    const { run, of } = world({ uploadBacklog: 10 });
    await run(() => of("ground:ensure").length > 0, 30);
    await run(() => false, 10);
    expect(of("chunk")).toEqual([]);
  });

  it("releases every chunk when a building layer switches off and re-admits it on return", async () => {
    stubTiles();
    const { send, run, of, handled } = world();
    await run(() => of("chunk").length >= 3);
    const built = new Set(of("chunk").map((event) => event.chunk.id));

    handled.length = 0;
    send({ type: "layers", layers: { ...ALL_LAYERS, overtureBuildings: false } });
    const unloaded = new Set(of("unload").map((event) => event.id));
    for (const id of built) expect(unloaded.has(id)).toBe(true);
    expect(of("obstruction").at(-1)?.lights).toBeUndefined();

    handled.length = 0;
    send({ type: "layers", layers: ALL_LAYERS });
    await run(() => of("chunk").length >= 3);
    expect(new Set(of("chunk").map((event) => event.chunk.id))).toEqual(built);
  });

  it("re-admits nothing while the lifecycle is frozen for a benchmark", async () => {
    stubTiles();
    const { send, run, of, handled } = world();
    await run(() => of("chunk").length >= 3);
    send({ type: "freeze", frozen: true });
    handled.length = 0;
    send({ type: "layers", layers: { ...ALL_LAYERS, buildingFull: false } });
    await run(() => false, 5);
    expect(of("chunk")).toEqual([]);
  });
});

describe("worker ground", () => {
  it("is ready once the render thread settles a tile, and re-arms after its grid is evicted", async () => {
    const requests: TileAddress[][] = [];
    const ground = new WorkerGround((tiles) => requests.push(tiles));
    const tile = geographicTileFor(ORIGIN.longitude, ORIGIN.latitude, 15);
    expect(ground.areTilesReady([tile])).toBe(false);
    let resolved = false;
    void ground.ensureTiles([tile]).then(() => {
      resolved = true;
    });
    // A second ask for the same pending tile is not re-sent.
    void ground.ensureTiles([tile]);
    expect(requests).toHaveLength(1);

    ground.store.put(flatGrid(tile));
    ground.markSettled([tile]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toBe(true);
    expect(ground.areTilesReady([tile])).toBe(true);
    expect(ground.sample(ORIGIN.longitude, ORIGIN.latitude)).toBe(GROUND);

    ground.drop([tile]);
    expect(ground.areTilesReady([tile])).toBe(false);
  });

  it("keeps a tile settled on a fallback ancestor until that ancestor goes", () => {
    const ground = new WorkerGround(() => undefined);
    const tile = geographicTileFor(ORIGIN.longitude, ORIGIN.latitude, 15);
    const parent = { level: 14, x: tile.x >> 1, y: tile.y >> 1 };
    ground.store.put(flatGrid(parent));
    ground.markSettled([tile]);
    expect(ground.areTilesReady([tile])).toBe(true);
    ground.drop([{ level: 13, x: 0, y: 0 }]);
    expect(ground.areTilesReady([tile])).toBe(true);
    ground.drop([parent]);
    expect(ground.areTilesReady([tile])).toBe(false);
  });
});
