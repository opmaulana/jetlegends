/// <reference lib="webworker" />

import { buildBuildingChunkGlb } from "./buildBuildingChunkGlb";
import { buildIrregularBuildingChunkGlb } from "./buildIrregularBuildingChunkGlb";
import type {
  BuildingChunkMetrics,
  BuildingChunkWorkerFailure,
  BuildingChunkWorkerRequest,
  BuildingChunkWorkerSuccess
} from "./BuildingTypes";

const workerScope = self as DedicatedWorkerGlobalScope;

function irregularMetrics(glb: ArrayBuffer, instances: number): BuildingChunkMetrics {
  const view = new DataView(glb);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLength)).trim()) as {
    accessors: { count: number }[];
  };
  return {
    vertices: json.accessors[0]?.count ?? 0,
    triangles: Math.floor((json.accessors[4]?.count ?? 0) / 3),
    instances,
    glbBytes: glb.byteLength
  };
}

workerScope.onmessage = (event: MessageEvent<BuildingChunkWorkerRequest>) => {
  const request = event.data;
  try {
    const glb = request.irregularBuildings?.length
      ? buildIrregularBuildingChunkGlb({
          buildings: request.irregularBuildings,
          longitudeDegrees: request.longitudeDegrees,
          latitudeDegrees: request.latitudeDegrees
        })
      : buildBuildingChunkGlb(request.buildings);
    const metrics = request.irregularBuildings?.length
      ? irregularMetrics(glb, request.irregularBuildings.length)
      : {
          vertices: request.buildings.length * 24,
          triangles: request.buildings.length * 12,
          instances: request.buildings.length,
          glbBytes: glb.byteLength
        };
    const response: BuildingChunkWorkerSuccess = {
      requestId: request.requestId,
      chunkId: request.chunkId,
      glb,
      metrics
    };
    workerScope.postMessage(response, [glb]);
  } catch (error) {
    const response: BuildingChunkWorkerFailure = {
      requestId: request.requestId,
      chunkId: request.chunkId,
      error: error instanceof Error ? error.message : String(error)
    };
    workerScope.postMessage(response);
  }
};
