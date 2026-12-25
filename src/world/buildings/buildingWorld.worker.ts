/// <reference lib="webworker" />
import { BuildingWorldHost } from "./BuildingWorldHost";
import type { BuildingWorldCommand } from "./BuildingWorldProtocol";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const host = new BuildingWorldHost((batch, transfer) => scope.postMessage(batch, transfer));

scope.onmessage = (event: MessageEvent<BuildingWorldCommand>) => host.handle(event.data);
