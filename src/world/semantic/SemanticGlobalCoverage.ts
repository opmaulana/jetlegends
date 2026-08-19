import type { SemanticTileAddress } from "./SemanticWorld";
import type { SemanticTileStreamerOptions } from "./SemanticTileStreamer";

/**
 * Global-addressable wiring supplied by the owning system.
 *
 * Absent for every indexed-static regional pack, which must keep its exact
 * previous behaviour: a 404 there is permanent absence, and nothing in this
 * object may leak into that path.
 */
export interface SemanticGlobalCoverage {
  tileState: SemanticTileStreamerOptions<never>["tileState"];
  onLazyMiss?: (address: SemanticTileAddress) => void;
  onReadyInconsistency?: SemanticTileStreamerOptions<never>["onReadyInconsistency"];
}
