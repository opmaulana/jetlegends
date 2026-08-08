/// <reference lib="webworker" />

import { buildBuildingChunkGlb } from "./buildBuildingChunkGlb";
import type {
  BuildingChunkWorkerFailure,
  BuildingChunkWorkerRequest,
  BuildingChunkWorkerSuccess
} from "./BuildingTypes";

const workerScope = self as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<BuildingChunkWorkerRequest>) => {
  const request = event.data;
  try {
    const glb = buildBuildingChunkGlb(request.buildings);
    const response: BuildingChunkWorkerSuccess = {
      requestId: request.requestId,
      chunkId: request.chunkId,
      glb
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

