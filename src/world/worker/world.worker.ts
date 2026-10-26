/// <reference lib="webworker" />
import { WorldWorkerRuntime } from "./WorldWorkerRuntime";
import {
  transferablesOf,
  type WorldWorkerEnvelope,
  type WorldWorkerReply
} from "./WorldWorkerProtocol";

const runtime = new WorldWorkerRuntime();
const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<WorldWorkerEnvelope>) => {
  const { id, request } = event.data;
  runtime.handle(request).then(
    (result) => {
      if (id === 0) return;
      const reply: WorldWorkerReply = { id, ok: true, result };
      scope.postMessage(reply, transferablesOf(result));
    },
    (error: unknown) => {
      if (id === 0) {
        console.error(`World worker ${request.type} failed`, error);
        return;
      }
      const reply: WorldWorkerReply = {
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
      scope.postMessage(reply);
    }
  );
};
