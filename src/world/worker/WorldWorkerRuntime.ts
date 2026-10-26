/**
 * The work a world worker does, independent of how messages reach it.
 *
 * `world.worker.ts` binds this to `self.onmessage`; tests and Worker-less
 * environments run it inline through `InlineWorldWorker`. Keeping it free of
 * messaging makes every job directly unit-testable.
 */
import {
  ElevationStore,
  gridExtremes,
  rasterizeQuantizedMesh,
  type ElevationGrid
} from "../elevation/ElevationGrid";
import { buildLightFieldCell } from "../lights/LightFieldBuilder";
import { mercatorTileBounds } from "../roads/RoadLeafAddressing";
import { RoadLeafSource } from "../roads/RoadLeafSource";
import {
  createRoadPaintScratch,
  paintRoadTile,
  type RoadCanvas2D
} from "../roads/RoadRasterPainter";
import type {
  RoadsPaintRequest,
  RoadsPaintResult,
  WorldWorkerRequest,
  WorldWorkerResults
} from "./WorldWorkerProtocol";

/** What painting needs from a canvas; OffscreenCanvas satisfies it. */
export interface RasterCanvas {
  getContext(type: "2d"): RoadCanvas2D | null;
  transferToImageBitmap?: () => ImageBitmap;
}

export type RasterCanvasFactory = (width: number, height: number) => RasterCanvas | undefined;

const defaultCanvasFactory: RasterCanvasFactory = (width, height) =>
  typeof OffscreenCanvas === "undefined"
    ? undefined
    : (new OffscreenCanvas(width, height) as unknown as RasterCanvas);

/** Counts strokes but draws nothing: used when no canvas exists. */
const NULL_CONTEXT: RoadCanvas2D = {
  lineWidth: 1,
  strokeStyle: "#000",
  lineCap: "round",
  lineJoin: "round",
  globalAlpha: 1,
  beginPath: () => undefined,
  moveTo: () => undefined,
  lineTo: () => undefined,
  stroke: () => undefined,
  setLineDash: () => undefined
};

export class WorldWorkerRuntime {
  /** This worker's copy of every resident grid; jobs sample it for feature heights. */
  readonly elevation = new ElevationStore();
  private roads?: RoadLeafSource;
  private readonly paintScratch = createRoadPaintScratch();
  private rastersPainted = 0;
  private cellsBuilt = 0;

  constructor(
    private readonly createCanvas: RasterCanvasFactory = defaultCanvasFactory,
    private readonly fetchImpl?: typeof fetch
  ) {}

  async handle<T extends WorldWorkerRequest>(request: T): Promise<WorldWorkerResults[T["type"]]> {
    type Result = WorldWorkerResults[T["type"]];
    switch (request.type) {
      case "elevation:rasterize": {
        const heights = rasterizeQuantizedMesh(request.payload, request.posts);
        const grid: ElevationGrid = {
          tile: request.tile,
          rectangle: request.rectangle,
          posts: request.posts,
          heights,
          ...gridExtremes(heights)
        };
        return grid as Result;
      }
      case "elevation:put":
        for (const grid of request.grids) this.elevation.put(grid);
        return undefined as Result;
      case "elevation:drop":
        for (const tile of request.tiles) this.elevation.drop(tile);
        return undefined as Result;
      case "roads:configure":
        this.roads = new RoadLeafSource(request.config, this.fetchImpl);
        return undefined as Result;
      case "roads:paint":
        return (await this.paint(request)) as Result;
      case "lights:build": {
        const leaves = await this.requireRoads().loadAll(request.leaves);
        this.cellsBuilt += 1;
        return buildLightFieldCell({
          cell: request.cell,
          features: leaves.flatMap((leaf) => leaf.features),
          ground: this.elevation,
          settlementIntensity: request.settlementIntensity,
          regionalEmission: request.regionalEmission,
          traffic: request.traffic
        }) as Result;
      }
      case "telemetry":
        return {
          elevationGrids: this.elevation.size,
          roads: this.roads?.telemetry,
          rastersPainted: this.rastersPainted,
          cellsBuilt: this.cellsBuilt
        } as Result;
    }
  }

  private requireRoads(): RoadLeafSource {
    if (!this.roads) throw new Error("Road leaf source used before roads:configure.");
    return this.roads;
  }

  private async paint(request: RoadsPaintRequest): Promise<RoadsPaintResult> {
    const leaves = await this.requireRoads().loadAll(request.leaves);
    const startedAt = performance.now();
    const bounds = mercatorTileBounds(request.tile);
    const canvas = leaves.length > 0 ? this.createCanvas(request.size, request.size) : undefined;
    const context = canvas?.getContext("2d") ?? NULL_CONTEXT;
    const stats = paintRoadTile(
      context,
      bounds,
      request.tile.z,
      request.size,
      leaves.map((leaf) => leaf.packed),
      request.style,
      this.paintScratch
    );
    this.rastersPainted += 1;
    const bitmap =
      !stats.empty && canvas?.transferToImageBitmap ? canvas.transferToImageBitmap() : undefined;
    return {
      bitmap,
      empty: stats.empty,
      segments: stats.segments,
      strokes: stats.strokes,
      paintMs: performance.now() - startedAt
    };
  }
}
