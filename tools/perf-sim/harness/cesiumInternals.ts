/**
 * Cesium 1.129 classes the harness binds to that the public typings omit.
 *
 * All of these are exported at runtime by @cesium/engine's index.js; only the
 * .d.ts leaves them out. Typing just the members used keeps the harness honest
 * about which internals it depends on.
 */
import * as Cesium from "cesium";
import type { Cartesian3, Cartographic, Ray, Rectangle, SceneMode } from "cesium";

export interface TerrainMesh {
  readonly indices: Uint16Array | Uint32Array;
}

interface CesiumInternals {
  GlobeSurfaceTile: {
    prototype: {
      pick(
        this: { renderedMesh: TerrainMesh },
        ray: Ray,
        mode: SceneMode,
        projection: unknown,
        cullBackFaces: boolean,
        result?: Cartesian3
      ): Cartesian3 | undefined;
    };
  };
  ApproximateTerrainHeights: {
    _terrainHeights: unknown;
    getMinimumMaximumHeights(rectangle: Rectangle): {
      minimumTerrainHeight: number;
      maximumTerrainHeight: number;
    };
  };
  ContextLimits: Record<string, number>;
  Scene: {
    prototype: {
      getHeight(cartographic: Cartographic, heightReference?: number): number | undefined;
      updateHeight(cartographic: Cartographic, callback: unknown, heightReference?: number): () => void;
    };
  };
}

const internals = Cesium as unknown as CesiumInternals;

export const GlobeSurfaceTile = internals.GlobeSurfaceTile;
export const ApproximateTerrainHeights = internals.ApproximateTerrainHeights;
export const ContextLimits = internals.ContextLimits;
export const ScenePrototype = internals.Scene.prototype;
