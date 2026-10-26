/**
 * Main-thread side of the world workers.
 *
 * `request` routes a job to one worker (by affinity key when the job depends
 * on state cached in that worker, else to the least busy one) and resolves
 * with its result. `broadcast` sends state every worker must hold, such as
 * elevation grids. `InlineWorldWorker` provides the same contract on the
 * calling thread for tests and for browsers without module workers.
 */
import { WorldWorkerRuntime, type RasterCanvasFactory } from "./WorldWorkerRuntime";
import type {
  WorldWorkerEnvelope,
  WorldWorkerReply,
  WorldWorkerRequest,
  WorldWorkerResults
} from "./WorldWorkerProtocol";

export interface WorldWorkerTransport {
  readonly size: number;
  request<T extends WorldWorkerRequest>(
    request: T,
    options?: { affinity?: string; transfer?: Transferable[] }
  ): Promise<WorldWorkerResults[T["type"]]>;
  broadcast(request: WorldWorkerRequest): void;
  /** Jobs sent and not yet answered. */
  readonly pending: number;
  destroy(): void;
}

function affinityIndex(key: string, size: number): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % size;
}

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  worker: number;
}

export class WorldWorkerPool implements WorldWorkerTransport {
  private readonly workers: Worker[];
  private readonly busy: number[];
  private readonly jobs = new Map<number, PendingJob>();
  private nextId = 1;
  private destroyed = false;

  constructor(factory: () => Worker, size: number) {
    this.workers = Array.from({ length: Math.max(1, size) }, (_, index) => {
      const worker = factory();
      worker.onmessage = (event: MessageEvent<WorldWorkerReply>) => this.onReply(event.data);
      worker.onerror = (event) => {
        console.error(`World worker ${index} failed`, event.message);
      };
      return worker;
    });
    this.busy = this.workers.map(() => 0);
  }

  /** The production pool: module workers, two by default, never more than cores − 2. */
  static create(
    size = Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 4) - 2))
  ): WorldWorkerPool {
    return new WorldWorkerPool(
      () => new Worker(new URL("./world.worker.ts", import.meta.url), { type: "module" }),
      size
    );
  }

  get size(): number {
    return this.workers.length;
  }

  get pending(): number {
    return this.jobs.size;
  }

  request<T extends WorldWorkerRequest>(
    request: T,
    options: { affinity?: string; transfer?: Transferable[] } = {}
  ): Promise<WorldWorkerResults[T["type"]]> {
    if (this.destroyed) return Promise.reject(new Error("World worker pool destroyed."));
    const worker =
      options.affinity !== undefined
        ? affinityIndex(options.affinity, this.workers.length)
        : this.busy.indexOf(Math.min(...this.busy));
    const id = this.nextId++;
    const envelope: WorldWorkerEnvelope = { id, request };
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve: resolve as (value: unknown) => void, reject, worker });
      this.busy[worker] += 1;
      this.workers[worker].postMessage(envelope, options.transfer ?? []);
    });
  }

  broadcast(request: WorldWorkerRequest): void {
    if (this.destroyed) return;
    const envelope: WorldWorkerEnvelope = { id: 0, request };
    for (const worker of this.workers) worker.postMessage(envelope);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const worker of this.workers) worker.terminate();
    for (const job of this.jobs.values()) job.reject(new Error("World worker pool destroyed."));
    this.jobs.clear();
  }

  private onReply(reply: WorldWorkerReply): void {
    const job = this.jobs.get(reply.id);
    if (!job) return;
    this.jobs.delete(reply.id);
    this.busy[job.worker] = Math.max(0, this.busy[job.worker] - 1);
    if (reply.ok) job.resolve(reply.result);
    else job.reject(new Error(reply.error));
  }
}

/** The worker contract run on the calling thread, one runtime per simulated worker. */
export class InlineWorldWorker implements WorldWorkerTransport {
  readonly runtimes: WorldWorkerRuntime[];
  private inFlight = 0;

  constructor(
    size = 1,
    options: { createCanvas?: RasterCanvasFactory; fetchImpl?: typeof fetch } = {}
  ) {
    this.runtimes = Array.from(
      { length: Math.max(1, size) },
      () => new WorldWorkerRuntime(options.createCanvas, options.fetchImpl)
    );
  }

  get size(): number {
    return this.runtimes.length;
  }

  get pending(): number {
    return this.inFlight;
  }

  async request<T extends WorldWorkerRequest>(
    request: T,
    options: { affinity?: string } = {}
  ): Promise<WorldWorkerResults[T["type"]]> {
    const runtime =
      this.runtimes[
        options.affinity !== undefined ? affinityIndex(options.affinity, this.runtimes.length) : 0
      ];
    this.inFlight += 1;
    try {
      // Same isolation as postMessage: the job sees a copy, not the caller's objects.
      return await runtime.handle(structuredClone(request));
    } finally {
      this.inFlight -= 1;
    }
  }

  broadcast(request: WorldWorkerRequest): void {
    for (const runtime of this.runtimes) void runtime.handle(structuredClone(request));
  }

  destroy(): void {
    for (const runtime of this.runtimes) runtime.elevation.clear();
  }
}
