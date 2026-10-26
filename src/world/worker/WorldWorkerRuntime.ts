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
import type { WorldWorkerRequest, WorldWorkerResults } from "./WorldWorkerProtocol";

export class WorldWorkerRuntime {
  /** This worker's copy of every resident grid; jobs sample it for feature heights. */
  readonly elevation = new ElevationStore();

  async handle<T extends WorldWorkerRequest>(request: T): Promise<WorldWorkerResults[T["type"]]> {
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
        return grid as WorldWorkerResults[T["type"]];
      }
      case "elevation:put":
        for (const grid of request.grids) this.elevation.put(grid);
        return undefined as WorldWorkerResults[T["type"]];
      case "elevation:drop":
        for (const tile of request.tiles) this.elevation.drop(tile);
        return undefined as WorldWorkerResults[T["type"]];
    }
  }
}
