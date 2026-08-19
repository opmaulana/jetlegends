import {
  neighboringTiles,
  semanticTileKey,
  webMercatorTileFor,
  type SemanticTileAddress,
  type SemanticTileKind
} from "./SemanticWorld";
import type { WorldTileAvailability } from "./WorldTileAvailability";

/**
 * Outcome of warming the semantic world under a spawn point.
 *
 * `degraded` is a first-class success, not an error path. The globe, terrain,
 * atmosphere and airports are all live before any semantic tile resolves, so a
 * slow or unreachable world service must hand the player a flyable aircraft
 * rather than an indefinite loading screen.
 */
export type SpawnWorldOutcome = "ready" | "degraded" | "unsupported";

export interface SpawnWorldResult {
  outcome: SpawnWorldOutcome;
  /**
   * The coordinates actually warmed. Reported rather than assumed: the whole
   * class of defect this gate is prone to is warming somewhere other than where
   * the aircraft spawns, which is invisible unless the position is surfaced.
   */
  latitude: number;
  longitude: number;
  /** Addresses in the near-field gate, not the whole route. */
  requested: number;
  ready: number;
  missing: number;
  elapsedMs: number;
  /** Set when the gate returned before every address resolved. */
  reason?: string;
}

export interface SpawnWorldOptions {
  latitude: number;
  longitude: number;
  zoom: number;
  availability: WorldTileAvailability;
  kinds?: readonly SemanticTileKind[];
  /**
   * Ring radius in tiles. One ring — the tile underneath plus its eight
   * neighbours — is the smallest gate that stops the player spawning into a
   * hole and then watching the city appear around them. It is deliberately
   * small and measured rather than a large radius chosen for comfort.
   */
  radius?: number;
  /** Upper bound on how long spawn may wait before degrading. */
  timeoutMs?: number;
  now?: () => number;
}

export function spawnNearFieldAddresses(
  latitude: number,
  longitude: number,
  zoom: number,
  radius = 1
): SemanticTileAddress[] {
  return neighboringTiles(webMercatorTileFor(latitude, longitude, zoom), radius);
}

/**
 * Resolve the minimum semantic near-field a ground spawn should wait for.
 *
 * This asks the availability service about a single ring and nothing else. It
 * must never wait on the route: 562 corridor tiles resolve to hundreds of
 * megabytes, and blocking spawn on them would turn streaming back into a
 * loading screen — the precise failure this stage exists to prevent.
 */
export async function warmSpawnWorld(options: SpawnWorldOptions): Promise<SpawnWorldResult> {
  const {
    latitude,
    longitude,
    zoom,
    availability,
    kinds = ["roads", "buildings"] as const,
    radius = 1,
    timeoutMs = 12_000,
    now = () => performance.now()
  } = options;

  const started = now();
  const addresses = spawnNearFieldAddresses(latitude, longitude, zoom, radius);
  const queries = addresses.flatMap((address) => kinds.map((kind) => ({ kind, address })));

  let timedOut = false;
  const timeout = new Promise<null>((resolve) => {
    setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, timeoutMs);
  });

  const resolved = await Promise.race([availability.resolve(queries), timeout]);
  const elapsedMs = Math.round(now() - started);

  if (!resolved) {
    return {
      outcome: "degraded",
      latitude,
      longitude,
      requested: queries.length,
      ready: 0,
      missing: queries.length,
      elapsedMs,
      reason: `near-field availability did not resolve within ${timeoutMs}ms`
    };
  }

  let ready = 0;
  let unsupported = 0;
  for (const address of addresses) {
    for (const kind of kinds) {
      const state = resolved.get(`${kind}:${semanticTileKey(address)}`);
      if (state === "READY") ready += 1;
      else if (state === "UNSUPPORTED") unsupported += 1;
    }
  }
  const missing = queries.length - ready;

  if (unsupported === queries.length) {
    // The world has no coverage at this level here. That is a definite answer,
    // so spawn proceeds immediately rather than waiting out the timeout.
    return {
      outcome: "unsupported",
      latitude,
      longitude,
      requested: queries.length,
      ready,
      missing,
      elapsedMs,
      reason: "no semantic coverage at this level"
    };
  }

  return {
    outcome: ready > 0 ? "ready" : "degraded",
    latitude,
    longitude,
    requested: queries.length,
    ready,
    missing,
    elapsedMs,
    reason: timedOut
      ? "timeout"
      : ready === queries.length
        ? undefined
        : `${missing} near-field object(s) not READY`
  };
}
