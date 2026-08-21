import {
  stageWorldPerfBenchmarkConfig,
  validateWorldPerfBenchmarkConfig,
  type WorldPerfBenchmarkConfig
} from "./WorldPerfBenchmarkConfig";

export const WORLD_PERF_MATRIX_STORAGE_KEY = "jet-legends.world-perf-matrix.v1";

const MATRIX_VERSION = 1;
// A matrix outlives individual page loads and, unlike a one-shot staged
// config, must also survive the tab being closed and reopened mid-queue.
// Bound it in time so an abandoned queue cannot resume days later.
const MATRIX_MAX_AGE_MS = 6 * 60 * 60 * 1_000;

/** One labelled cell of a matrix, recorded whether it succeeded or failed. */
export interface WorldPerfMatrixEntry {
  readonly label: string;
  readonly config: WorldPerfBenchmarkConfig;
}

export interface WorldPerfMatrixState {
  readonly version: typeof MATRIX_VERSION;
  readonly startedAtEpochMs: number;
  readonly entries: readonly WorldPerfMatrixEntry[];
  /** Index of the cell that the next boot is expected to run. */
  readonly index: number;
  readonly results: readonly { label: string; result: unknown }[];
}

export interface WorldPerfMatrixSpec {
  readonly label?: string;
  readonly [key: string]: unknown;
}

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function write(state: WorldPerfMatrixState | null): void {
  const store = storage();
  if (!store) return;
  try {
    if (state === null) store.removeItem(WORLD_PERF_MATRIX_STORAGE_KEY);
    else store.setItem(WORLD_PERF_MATRIX_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* A full or blocked store simply ends the matrix; runs stay single-shot. */
  }
}

export function readWorldPerfMatrixState(): WorldPerfMatrixState | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(WORLD_PERF_MATRIX_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as WorldPerfMatrixState;
    if (parsed.version !== MATRIX_VERSION || !Array.isArray(parsed.entries)) return null;
    if (
      typeof parsed.startedAtEpochMs !== "number" ||
      Date.now() - parsed.startedAtEpochMs < 0 ||
      Date.now() - parsed.startedAtEpochMs > MATRIX_MAX_AGE_MS
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearWorldPerfMatrix(): void {
  write(null);
}

/**
 * Validate every cell up front, then stage the first one and reload.
 *
 * Rejecting the whole matrix before the first reload keeps a typo from being
 * discovered twenty minutes into a run.
 */
export function startWorldPerfMatrix(specs: readonly WorldPerfMatrixSpec[]): {
  status: "accepted";
  cells: number;
  entries: readonly WorldPerfMatrixEntry[];
} {
  if (!import.meta.env.DEV) {
    throw new Error("World performance matrix is available only in development");
  }
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error("startWorldPerfMatrix requires a non-empty array of run specifications");
  }

  const entries: WorldPerfMatrixEntry[] = specs.map((spec, position) => {
    const { label, ...overrides } = spec;
    try {
      return {
        label: typeof label === "string" && label.trim() !== "" ? label : `run-${position + 1}`,
        config: validateWorldPerfBenchmarkConfig(overrides)
      };
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught);
      throw new Error(`Matrix cell ${position + 1} (${label ?? "unlabelled"}) is invalid: ${reason}`);
    }
  });

  write({
    version: MATRIX_VERSION,
    startedAtEpochMs: Date.now(),
    entries,
    index: 0,
    results: []
  });
  stageWorldPerfBenchmarkConfig(entries[0].config);
  window.setTimeout(() => window.location.reload(), 0);
  return { status: "accepted", cells: entries.length, entries };
}

/**
 * Record the finished cell and stage the next one.
 *
 * Driven by `jla-benchmark-complete`, which fires for aborted runs too, so a
 * single failing cell advances the matrix instead of stalling it.
 */
export function recordWorldPerfMatrixResult(result: unknown): {
  advanced: boolean;
  done: boolean;
  completed: number;
  total: number;
} {
  const state = readWorldPerfMatrixState();
  if (!state) return { advanced: false, done: true, completed: 0, total: 0 };

  const entry = state.entries[state.index];
  if (!entry) {
    write(null);
    return { advanced: false, done: true, completed: state.results.length, total: state.entries.length };
  }

  const results = [...state.results, { label: entry.label, result }];
  const nextIndex = state.index + 1;
  const done = nextIndex >= state.entries.length;

  write({ ...state, index: nextIndex, results });

  if (done) {
    return { advanced: false, done: true, completed: results.length, total: state.entries.length };
  }

  stageWorldPerfBenchmarkConfig(state.entries[nextIndex].config);
  // Let the completed result settle on window before the document is replaced.
  window.setTimeout(() => window.location.reload(), 250);
  return { advanced: true, done: false, completed: results.length, total: state.entries.length };
}

/** Whether this boot is a matrix cell rather than a one-off run. */
export function isWorldPerfMatrixActive(): boolean {
  const state = readWorldPerfMatrixState();
  return state !== null && state.index < state.entries.length;
}

export function getWorldPerfMatrixResults(): {
  total: number;
  completed: number;
  done: boolean;
  results: readonly { label: string; result: unknown }[];
} | null {
  const state = readWorldPerfMatrixState();
  if (!state) return null;
  return {
    total: state.entries.length,
    completed: state.results.length,
    done: state.results.length >= state.entries.length,
    results: state.results
  };
}
