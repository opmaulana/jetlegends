import type { RoadRepresentationTier } from "./RoadVisualBatch";

export type RoadTransitionState =
  | "STABLE"
  | "PREPARE_REQUESTED"
  | "PREPARING"
  | "READY_TO_SWAP"
  | "RETIRING";

export interface RoadLifecycleCounters {
  transitionRequests: number;
  preparedBuilds: number;
  retainedTierHits: number;
  retainedTierMisses: number;
  supersededPreparations: number;
  reusedRepresentations: number;
  newlyConstructedRepresentations: number;
  destroyedRepresentations: number;
  deferredDestroys: number;
  preparationFailures: number;
  stalePreparedResults: number;
}

export function emptyRoadLifecycleCounters(): RoadLifecycleCounters {
  return {
    transitionRequests: 0,
    preparedBuilds: 0,
    retainedTierHits: 0,
    retainedTierMisses: 0,
    supersededPreparations: 0,
    reusedRepresentations: 0,
    newlyConstructedRepresentations: 0,
    destroyedRepresentations: 0,
    deferredDestroys: 0,
    preparationFailures: 0,
    stalePreparedResults: 0
  };
}

export interface RoadTransitionRequest {
  readonly revision: number;
  readonly tier: RoadRepresentationTier;
  readonly semanticRevision: number;
}

/**
 * Minimal revision authority for an individual semantic road batch. Cesium
 * resources remain renderer-owned; this object only decides whether a result
 * is still eligible to replace the current representation.
 */
export class RoadRepresentationLifecycle {
  state: RoadTransitionState = "STABLE";
  desiredRevision = 0;
  desiredTier: RoadRepresentationTier;
  currentTier: RoadRepresentationTier;
  semanticRevision: number;
  prepared?: RoadTransitionRequest;
  retainedTier?: RoadRepresentationTier;

  constructor(
    currentTier: RoadRepresentationTier,
    semanticRevision: number,
    private readonly counters: RoadLifecycleCounters
  ) {
    this.currentTier = currentTier;
    this.desiredTier = currentTier;
    this.semanticRevision = semanticRevision;
  }

  request(
    tier: RoadRepresentationTier,
    semanticRevision = this.semanticRevision
  ): RoadTransitionRequest {
    if (semanticRevision !== this.semanticRevision) this.invalidateSemantic(semanticRevision);
    if (tier === this.desiredTier && this.state !== "STABLE") {
      return { revision: this.desiredRevision, tier, semanticRevision };
    }
    if (this.prepared && this.prepared.tier !== tier) this.counters.supersededPreparations += 1;
    this.desiredTier = tier;
    this.desiredRevision += 1;
    this.prepared = undefined;
    this.state = tier === this.currentTier ? "STABLE" : "PREPARE_REQUESTED";
    this.counters.transitionRequests += 1;
    return { revision: this.desiredRevision, tier, semanticRevision };
  }

  beginPreparation(request: RoadTransitionRequest): boolean {
    if (!this.isCurrent(request) || this.state !== "PREPARE_REQUESTED") return false;
    this.prepared = request;
    this.state = "PREPARING";
    this.counters.preparedBuilds += 1;
    return true;
  }

  markReady(request: RoadTransitionRequest): boolean {
    if (!this.isCurrent(request) || this.prepared?.revision !== request.revision) {
      this.counters.stalePreparedResults += 1;
      return false;
    }
    this.state = "READY_TO_SWAP";
    return true;
  }

  completeSwap(request: RoadTransitionRequest, reused: boolean): boolean {
    if (!this.isCurrent(request) || this.state !== "READY_TO_SWAP") {
      this.counters.stalePreparedResults += 1;
      return false;
    }
    this.currentTier = request.tier;
    this.prepared = undefined;
    this.state = "STABLE";
    if (reused) this.counters.reusedRepresentations += 1;
    else this.counters.newlyConstructedRepresentations += 1;
    return true;
  }

  completeRetainedSwap(request: RoadTransitionRequest): boolean {
    if (!this.isCurrent(request) || this.state !== "PREPARE_REQUESTED") {
      this.counters.stalePreparedResults += 1;
      return false;
    }
    this.currentTier = request.tier;
    this.state = "STABLE";
    this.counters.reusedRepresentations += 1;
    return true;
  }

  fail(request: RoadTransitionRequest): void {
    if (!this.isCurrent(request)) return;
    this.prepared = undefined;
    this.state = "STABLE";
    this.desiredTier = this.currentTier;
    this.counters.preparationFailures += 1;
  }

  retain(tier: RoadRepresentationTier): void {
    this.retainedTier = tier;
  }

  reuseRetained(tier: RoadRepresentationTier): boolean {
    if (this.retainedTier !== tier) {
      this.counters.retainedTierMisses += 1;
      return false;
    }
    this.counters.retainedTierHits += 1;
    return true;
  }

  invalidateSemantic(semanticRevision: number): void {
    if (this.prepared) this.counters.supersededPreparations += 1;
    this.semanticRevision = semanticRevision;
    this.desiredRevision += 1;
    this.prepared = undefined;
    this.retainedTier = undefined;
    this.desiredTier = this.currentTier;
    this.state = "STABLE";
  }

  private isCurrent(request: RoadTransitionRequest): boolean {
    return (
      request.revision === this.desiredRevision &&
      request.tier === this.desiredTier &&
      request.semanticRevision === this.semanticRevision
    );
  }
}

export interface ElapsedBudgetResult {
  readonly completed: number;
  readonly elapsedMs: number;
  readonly remaining: number;
  readonly overrunMs: number;
}

/** Deterministic elapsed-time authority. Operation count is only a backstop. */
export function processElapsedBudget<T>(
  queue: T[],
  operation: (item: T) => void,
  options: { budgetMs: number; maxOperations: number; now: () => number }
): ElapsedBudgetResult {
  const started = options.now();
  let completed = 0;
  while (queue.length > 0 && completed < options.maxOperations) {
    if (completed > 0 && options.now() - started >= options.budgetMs) break;
    const item = queue.shift();
    if (item === undefined) break;
    operation(item);
    completed += 1;
    if (options.now() - started >= options.budgetMs) break;
  }
  const elapsedMs = options.now() - started;
  return {
    completed,
    elapsedMs,
    remaining: queue.length,
    overrunMs: Math.max(0, elapsedMs - options.budgetMs)
  };
}

interface Retirement<T> {
  readonly value: T;
  readonly destroy: (value: T) => void;
}

/** Resources are already detached/hidden before entering this bounded queue. */
export class DeferredRetirementQueue<T extends object> {
  private readonly queued = new Set<T>();
  private readonly queue: Retirement<T>[] = [];
  peak = 0;

  get size(): number {
    return this.queue.length;
  }

  enqueue(value: T, destroy: (value: T) => void): boolean {
    if (this.queued.has(value)) return false;
    this.queued.add(value);
    this.queue.push({ value, destroy });
    this.peak = Math.max(this.peak, this.queue.length);
    return true;
  }

  drain(options: {
    budgetMs: number;
    maxOperations: number;
    now: () => number;
  }): ElapsedBudgetResult {
    return processElapsedBudget(
      this.queue,
      (entry) => {
        this.queued.delete(entry.value);
        entry.destroy(entry.value);
      },
      options
    );
  }

  drainAll(): number {
    let count = 0;
    for (const entry of this.queue.splice(0)) {
      this.queued.delete(entry.value);
      entry.destroy(entry.value);
      count += 1;
    }
    return count;
  }
}
