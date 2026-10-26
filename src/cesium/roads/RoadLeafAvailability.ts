/**
 * Whether a road leaf can be painted from now, may exist later, or never will.
 *
 * - Indexed packs: the manifest's tile index is authoritative.
 * - Global worlds with a tile-state registry: READY paints, terminal and
 *   never-compiled states are empty, and in-flight states wait. Unknown
 *   addresses are resolved in batches and wait meanwhile.
 * - Global worlds without a registry: always fetch; a 404 is empty.
 */
import {
  semanticTileKey,
  isGlobalAddressable,
  type SemanticTileAddress,
  type SemanticWorldManifest
} from "../../world/semantic/SemanticWorld";
import type { WorldTileAvailability } from "../../world/semantic/WorldTileAvailability";
import { isTerminalFailure } from "../../world/semantic/WorldTileState";
import type { RoadLeafAvailability } from "./RoadSurfaceImageryProvider";

export function createRoadLeafAvailability(
  manifest: SemanticWorldManifest,
  registry?: WorldTileAvailability
): RoadLeafAvailability {
  const index = manifest.tileIndex?.roads;
  if (index && !isGlobalAddressable(manifest)) {
    const present = new Set(index.map((address) => semanticTileKey(address)));
    return { state: (address) => (present.has(semanticTileKey(address)) ? "ready" : "absent") };
  }
  if (!registry) return { state: () => "ready" };
  const unresolved = new Map<string, SemanticTileAddress>();
  const resolving = new Set<string>();
  let flushScheduled = false;
  const flush = () => {
    flushScheduled = false;
    const batch = [...unresolved.values()];
    unresolved.clear();
    for (const address of batch) resolving.add(semanticTileKey(address));
    void registry
      .resolve(batch.map((address) => ({ kind: "roads" as const, address })))
      .finally(() => {
        for (const address of batch) resolving.delete(semanticTileKey(address));
      });
  };
  return {
    state(address) {
      const state = registry.peek({ kind: "roads", address });
      if (state === "READY") return "ready";
      // Never compiled is treated as nothing to paint; only the aircraft's own
      // residency asks the compiler for tiles.
      if (state === "MISSING" || isTerminalFailure(state)) return "absent";
      if (state === "UNKNOWN") {
        const key = semanticTileKey(address);
        if (!resolving.has(key)) unresolved.set(key, address);
        if (!flushScheduled && unresolved.size > 0) {
          flushScheduled = true;
          queueMicrotask(flush);
        }
      }
      return "pending";
    }
  };
}
