export type RoadBatchingArm = "wr1" | "batched" | "persistent" | "incremental";

export type RoadRepresentationTier =
  | "FULL_METRIC"
  | "SURFACE"
  | "CORRIDOR"
  | "MAJOR_NETWORK"
  | "NONE";

export const ROAD_REPRESENTATION_TIERS: readonly RoadRepresentationTier[] = [
  "FULL_METRIC",
  "SURFACE",
  "CORRIDOR",
  "MAJOR_NETWORK",
  "NONE"
];

export const ROAD_REPRESENTATION_RANK: Readonly<Record<RoadRepresentationTier, number>> = {
  FULL_METRIC: 0,
  SURFACE: 1,
  CORRIDOR: 2,
  MAJOR_NETWORK: 3,
  NONE: 4
};

export interface RoadRenderBatchLimits {
  readonly maxSegments: number;
  readonly maxVertices: number;
}

/** Accepted WR1 safety chunks versus V2 feature-local consolidated chunks. */
export const ROAD_RENDER_BATCH_LIMITS: Readonly<Record<RoadBatchingArm, RoadRenderBatchLimits>> = {
  wr1: { maxSegments: 1_024, maxVertices: 8_000 },
  // EGLL's accepted 28 semantic tiles produced 94 WR1 chunks: about 2,981
  // segments per semantic tile. A 4,096/32k probe collapsed the common case to
  // one owner but made immutable-primitive teardown 17x more expensive. The
  // 2,048/16k boundary retains local replacement safety while roughly halving
  // spatial owner fragmentation.
  batched: { maxSegments: 2_048, maxVertices: 16_000 },
  // C changes ownership lifetime only. Keeping B and C on the same payload
  // boundary makes their runtime comparison causal.
  persistent: { maxSegments: 2_048, maxVertices: 16_000 },
  // D changes first-time FULL construction only. Holding the B/C payload
  // boundary fixed keeps the CPU-versus-command comparison causal.
  incremental: { maxSegments: 2_048, maxVertices: 16_000 }
};

export type RoadVisualBatchKind =
  | "surface-ground"
  | "near-surface-metric"
  | "shoulder-metric"
  | "marking-metric"
  | "connector-metric"
  | "bridge-elevated"
  | "glow-ground"
  | "corridor-ellipsoid"
  | "lamp-billboard"
  | "traffic-billboard";

export interface RoadVisualBatchKeyInput {
  readonly spatialChunk: string;
  readonly tier: RoadRepresentationTier;
  readonly kind: RoadVisualBatchKind;
  readonly clampMode: "ground" | "ellipsoid" | "elevated" | "screen";
  readonly appearance: string;
  readonly translucent: boolean;
  readonly styleBucket: string;
}

/**
 * Exact submission-compatibility key. Feature identity is intentionally absent:
 * compatible road instances share an owner while their GeometryInstance ids
 * remain available to Cesium where picking/debug lookup is enabled.
 */
export function roadVisualBatchKey(input: RoadVisualBatchKeyInput): string {
  return [
    input.spatialChunk,
    input.tier,
    input.kind,
    input.clampMode,
    input.appearance,
    input.translucent ? "alpha" : "opaque",
    input.styleBucket
  ].join("|");
}

/** Future governor hook: cap fidelity without changing spatial relevance. */
export function capRoadRepresentationTier(
  ideal: RoadRepresentationTier,
  ceiling: RoadRepresentationTier
): RoadRepresentationTier {
  return ROAD_REPRESENTATION_RANK[ideal] < ROAD_REPRESENTATION_RANK[ceiling] ? ceiling : ideal;
}

export interface RetainedRoadTierState {
  readonly fullMetric: boolean;
  readonly surface: boolean;
  readonly corridor: boolean;
  readonly majorNetwork: boolean;
}

export function canReuseRoadRepresentationTier(
  retained: RetainedRoadTierState,
  desired: RoadRepresentationTier
): boolean {
  if (desired === "NONE") return true;
  if (desired === "FULL_METRIC") return retained.fullMetric;
  if (desired === "SURFACE") return retained.surface || retained.fullMetric;
  if (desired === "CORRIDOR") return retained.corridor;
  return retained.majorNetwork;
}

/**
 * Persistent ownership is production policy from V6 onwards.
 *
 * WR1 rebuilt a tile's whole physical representation whenever its road visual
 * band changed. At 750 kt that band is crossed constantly, so the dominant
 * rebuild trigger in a dense-London night capture was ROAD_VISUAL_BAND —
 * 29,810 triggers against zero for NEW_TILE and zero for MPP_RATIO. The
 * geometry being rebuilt was semantically identical each time.
 *
 * `persistent` keeps the retained representation across those transitions and
 * reattaches it, which is what the band actually needs. The counterbalanced
 * capture that certified this measured road P50 3.60 -> 0.70 ms, rebuild P50
 * 2.90 -> 0 ms and 581 -> 361 scene commands on the same semantic workload.
 *
 * `incremental` is deliberately NOT the default: it changes first-time FULL
 * construction and ended captures with unfinished promotion backlog, which
 * buys a command count that only looks better because work never completed.
 */
export function readRoadBatchingArm(): RoadBatchingArm {
  if (!import.meta.env.DEV) return "persistent";
  try {
    const query =
      typeof window === "undefined"
        ? null
        : new URLSearchParams(window.location.search).get("roadBatchingArm");
    if (query === "A" || query === "wr1") return "wr1";
    if (query === "B" || query === "batched") return "batched";
    if (query === "C" || query === "persistent") return "persistent";
    if (query === "D" || query === "incremental") return "incremental";
    const stored = globalThis.localStorage?.getItem("jla.roadBatchingArm");
    if (stored === "A" || stored === "wr1") return "wr1";
    if (stored === "B" || stored === "batched") return "batched";
    if (stored === "C" || stored === "persistent") return "persistent";
    if (stored === "D" || stored === "incremental") return "incremental";
  } catch {
    // Storage is absent in tests and workers; retain the accepted default.
  }
  return "persistent";
}
