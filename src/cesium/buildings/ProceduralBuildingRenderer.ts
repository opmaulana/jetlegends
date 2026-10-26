import {
  BillboardCollection,
  Cartesian3,
  Color,
  DistanceDisplayCondition,
  HeightReference,
  Math as CesiumMath,
  type Viewer
} from "cesium";
import type { TileAddress } from "../../world/elevation/ElevationGrid";
import {
  footprintGround,
  groundTilesForPoints,
  type GroundSource
} from "../../world/elevation/GroundSource";
import { BuildingChunkManager, type BuildingChunkLifecycleTelemetry } from "./BuildingChunkManager";
import type { BuildingInstance, IrregularBuildingInstance } from "./BuildingTypes";
import {
  fitSimpleBuilding,
  DEFAULT_BUILDING_WORLD_RADII,
  inferBuildingDimensions,
  representationForBuilding,
  resolveRoof,
  type BuildingGraphTile,
  type SemanticBuilding,
  type SemanticBuildingPart
} from "../../world/buildings";
import {
  buildingObstructionProfile,
  obstructionLightIntensity,
  type BuildingObstructionProfile
} from "../../world/buildings/BuildingObstructionLighting";
import type { NightLightingState } from "../../world/night";
import { getWorldPerfIsolationAtBoot } from "../../game/WorldPerfBenchmarkConfig";
import {
  rankBuildingsByHeight,
  selectEligiblePrefix
} from "../../world/buildings/BuildingHeightRanking";
import { readUrbanConfig } from "../../world/urban/UrbanConfig";
import type { UrbanConfig } from "../../world/urban/UrbanTypes";

interface RenderedBuildingTile {
  irregularChunks: number;
  buildingCount: number;
  simpleCount: number;
  irregularCount: number;
  generatedCount: number;
  massingCount: number;
  structuralCount: number;
  fullVertexCost: number;
  massingSignature: string;
  candidateSignature: string;
  obstruction?: BillboardCollection;
  obstructionProfiles: readonly BuildingObstructionProfile[];
  compiledUrbanDescriptors: number;
  landmarkBuildings: number;
  urbanArchetypeBuckets: readonly string[];
}

const MAX_IRREGULAR_BUILDINGS_PER_CHUNK = 1_024;

/**
 * One graph tile's ordinary-render ownership, supplied by the owner of the BuildingGraph.
 *
 * Passed in rather than resolved here so the renderer keeps no reference to the semantic graph
 * and stays directly testable with a literal set.
 */
export interface BuildingRenderOwnership {
  /** Ids this tile holds but must not draw, because another resident tile owns them. */
  disowned: ReadonlySet<string>;
  /**
   * Bumped when this tile's owned set changes.
   *
   * Diagnostic only. It is deliberately NOT part of the admission cache key: keying the cache on
   * it forced the expensive per-tile derivation to rerun on every neighbour transition.
   */
  revision: number;
}

export interface ProceduralBuildingStats {
  urbanMode: UrbanConfig["mode"];
  compiledUrbanDescriptors: number;
  landmarkBuildings: number;
  urbanArchetypeBuckets: number;
  tiles: number;
  buildings: number;
  simpleInstances: number;
  irregularBuildings: number;
  generatedBuildings: number;
  blueprintBuildings: number;
  massingInstances: number;
  structuralBuildings: number;
  fullBuildings: number;
  drawBatches: number;
  residentChunks: number;
  pendingChunks: number;
  workerQueue: number;
  gpuUploadQueue: number;
  vertices: number;
  triangles: number;
  glbBytes: number;
  obstructionLights: number;
  workerMaxMs: number;
  uploadMaxMs: number;
  transferredBytes: number;
  uploadsInFlight: number;
}

export interface ProceduralBuildingTimingTelemetry {
  count: number;
  lastMs: number;
  totalMs: number;
  maxMs: number;
}

export interface ProceduralBuildingTierChangeTelemetry {
  /** Chunk load requests issued for this representation tier. */
  admissions: number;
  /** Chunk unload requests issued for known rendered tiles. */
  removals: number;
}

export interface ProceduralBuildingCurrentTierTelemetry {
  /** Logical representation chunks currently admitted by the renderer. */
  chunks: number;
  /** Building identities currently assigned to this representation tier. */
  buildings: number;
}

/** Constant-time snapshot of the representations currently admitted for rendering. */
export interface ProceduralBuildingCurrentTelemetry {
  activeTiles: number;
  activeBuildings: number;
  massing: ProceduralBuildingCurrentTierTelemetry;
  structural: ProceduralBuildingCurrentTierTelemetry;
  full: ProceduralBuildingCurrentTierTelemetry;
}

/** Constant-time cumulative tile admission/removal attribution. */
interface DeferredAdmission {
  key: string;
  tile: BuildingGraphTile;
  osmTilesetHealthy: boolean;
  premiumMatch?: (building: SemanticBuilding) => boolean;
  ownership?: BuildingRenderOwnership;
}

export interface ProceduralBuildingLifecycleTelemetry {
  /** Admissions parked until their ground heights were resident. */
  groundDeferrals: number;
  admissionAttempts: number;
  admissions: number;
  unchangedAdmissions: number;
  removalAttempts: number;
  removals: number;
  admission: ProceduralBuildingTimingTelemetry;
  removal: ProceduralBuildingTimingTelemetry;
  tierChanges: {
    massing: ProceduralBuildingTierChangeTelemetry;
    structural: ProceduralBuildingTierChangeTelemetry;
    full: ProceduralBuildingTierChangeTelemetry;
  };
  /** Per-admission decomposition of the decision pipeline above geometry. */
  phases: {
    identities: ProceduralBuildingTimingTelemetry;
    classification: ProceduralBuildingTimingTelemetry;
    tileTotals: ProceduralBuildingTimingTelemetry;
    ranking: ProceduralBuildingTimingTelemetry;
    signature: ProceduralBuildingTimingTelemetry;
    geometry: ProceduralBuildingTimingTelemetry;
  };
  /**
   * Resident identities versus the subset actually walked and LOD-classified.
   * Separated so "177k resident" can never be misread as "177k classified".
   */
  identitiesConstructed: number;
  identitiesClassified: number;
  /** Cumulative sort input/retained volume, to expose retention ratio. */
  rankingSort1Input: number;
  rankingSort1Retained: number;
  rankingSort2Input: number;
  rankingSort2Retained: number;
  identityCacheHits: number;
  identityCacheMisses: number;
  rankCacheHits: number;
  rankCacheMisses: number;
  rankBuilds: number;
  /** Cumulative resident copies not admitted because another tile owns the identity. */
  duplicateAdmissionsPrevented: number;
  structuralAvailable: number;
  structuralInspected: number;
  representationCalls: number;
  current: ProceduralBuildingCurrentTelemetry;
}

function createTimingTelemetry(): ProceduralBuildingTimingTelemetry {
  return { count: 0, lastMs: 0, totalMs: 0, maxMs: 0 };
}

function createTierChangeTelemetry(): ProceduralBuildingTierChangeTelemetry {
  return { admissions: 0, removals: 0 };
}

function createCurrentTierTelemetry(): ProceduralBuildingCurrentTierTelemetry {
  return { chunks: 0, buildings: 0 };
}

let obstructionSpriteCanvas: HTMLCanvasElement | undefined;
function obstructionSprite(): HTMLCanvasElement {
  if (obstructionSpriteCanvas) return obstructionSpriteCanvas;
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(8, 8, 0, 8, 8, 8);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.18, "rgba(255,42,30,1)");
  gradient.addColorStop(1, "rgba(255,0,0,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 16, 16);
  obstructionSpriteCanvas = canvas;
  return canvas;
}

function centroid(building: SemanticBuilding): { longitude: number; latitude: number } {
  const points = building.footprint.polygons.flatMap((polygon) => polygon.outer.slice(0, -1));
  return {
    longitude: points.reduce((sum, point) => sum + point.longitude, 0) / Math.max(1, points.length),
    latitude: points.reduce((sum, point) => sum + point.latitude, 0) / Math.max(1, points.length)
  };
}

function partAsBuilding(part: SemanticBuildingPart, parent: SemanticBuilding): SemanticBuilding {
  return {
    ...parent,
    id: part.id,
    footprint: part.footprint,
    parts: undefined,
    sources: part.sources.length > 0 ? part.sources : parent.sources,
    heightMeters: part.heightMeters ?? parent.heightMeters,
    numFloors: part.numFloors ?? parent.numFloors,
    minHeightMeters: part.minHeightMeters ?? parent.minHeightMeters,
    minFloor: part.minFloor ?? parent.minFloor,
    facadeMaterial: part.facadeMaterial ?? parent.facadeMaterial,
    facadeColor: part.facadeColor ?? parent.facadeColor,
    roof: part.roof ?? parent.roof
  };
}

function archetypeCode(building: SemanticBuilding): number {
  if (building.archetype === "office") return 1;
  if (building.archetype === "hotel") return 2;
  if (building.archetype === "warehouse" || building.archetype === "industrial") return 3;
  if (building.archetype === "hospital") return 4;
  return 0;
}

function reportChunkError(message: string, error: unknown): void {
  if (error instanceof Error && error.message === "BuildingChunkManager was destroyed.") return;
  console.warn(message, error);
}

function candidateSignatureFor(buildings: readonly SemanticBuilding[]): string {
  let hash = 2_166_136_261;
  for (const building of buildings) {
    for (const character of building.id) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 16_777_619);
    }
  }
  return `${buildings.length}:${hash >>> 0}`;
}

/** Existing instanced fast path plus one worker-built Cesium batch for irregular polygons. */
export class ProceduralBuildingRenderer {
  private readonly simple: BuildingChunkManager;
  private readonly tiles = new Map<string, RenderedBuildingTile>();
  private lastObstructionUpdateMs = 0;
  private obstructionVisible = true;
  private simpleVisible = true;
  private irregularVisible = true;
  private obstructionDetailRadius = 70_000;
  private maximumMassingInstances = 40_000;
  private maximumStructuralBuildings = 4_000;
  private maximumFullBuildings = 1_000;
  private maximumBuildingVertices = 3_000_000;
  private readonly massingOnly = ["massing-only", "massing-only-frozen"].includes(
    getWorldPerfIsolationAtBoot()
  );
  // Diagnostic split: every identity/classification/ranking decision above the
  // geometry step still runs; only the geometry and primitive ownership below
  // it are skipped. Never a visual mode.
  /** Set when geometry work begins; closed in `activateTile`'s finally so
   *  every early return out of the geometry stage is still attributed. */
  /** Immutable per-tile admission data, keyed by the tile object revision. */
  private readonly admissionCache = new WeakMap<
    BuildingGraphTile,
    {
      identities: SemanticBuilding[];
      ranked: SemanticBuilding[];
      compiledUrbanDescriptors: number;
      landmarkBuildings: number;
      urbanArchetypeBuckets: readonly string[];
    }
  >();
  private pendingGeometryStartedAt: number | null = null;
  private readonly drawSuppressed =
    getWorldPerfIsolationAtBoot() === "building-render-off-pipeline-on";
  private readonly lifecycle: ProceduralBuildingLifecycleTelemetry = {
    groundDeferrals: 0,
    admissionAttempts: 0,
    admissions: 0,
    unchangedAdmissions: 0,
    removalAttempts: 0,
    removals: 0,
    admission: createTimingTelemetry(),
    removal: createTimingTelemetry(),
    tierChanges: {
      massing: createTierChangeTelemetry(),
      structural: createTierChangeTelemetry(),
      full: createTierChangeTelemetry()
    },
    phases: {
      identities: createTimingTelemetry(),
      classification: createTimingTelemetry(),
      tileTotals: createTimingTelemetry(),
      ranking: createTimingTelemetry(),
      signature: createTimingTelemetry(),
      geometry: createTimingTelemetry()
    },
    identitiesConstructed: 0,
    identitiesClassified: 0,
    rankingSort1Input: 0,
    rankingSort1Retained: 0,
    rankingSort2Input: 0,
    rankingSort2Retained: 0,
    identityCacheHits: 0,
    identityCacheMisses: 0,
    rankCacheHits: 0,
    rankCacheMisses: 0,
    rankBuilds: 0,
    duplicateAdmissionsPrevented: 0,
    structuralAvailable: 0,
    structuralInspected: 0,
    representationCalls: 0,
    current: {
      activeTiles: 0,
      activeBuildings: 0,
      massing: createCurrentTierTelemetry(),
      structural: createCurrentTierTelemetry(),
      full: createCurrentTierTelemetry()
    }
  };

  /** Terrain tiles under each semantic tile's buildings, keyed by tile revision. */
  private readonly groundTiles = new WeakMap<BuildingGraphTile, TileAddress[]>();
  /** Admissions waiting for their ground heights, latest request per key. */
  private readonly awaitingGround = new Map<string, DeferredAdmission>();
  private readonly groundSettled = new Set<string>();

  constructor(
    private readonly viewer: Viewer,
    private readonly ground: GroundSource,
    private readonly urbanConfig: UrbanConfig = readUrbanConfig()
  ) {
    this.simple = new BuildingChunkManager(viewer);
  }

  /**
   * Admit a semantic tile. Buildings are only ever placed on resident ground
   * heights: if those are not loaded yet, the admission is parked, the heights
   * are requested, and `pumpDeferredAdmissions` completes it on a later frame.
   */
  activateTile(
    key: string,
    tile: BuildingGraphTile,
    osmTilesetHealthy: boolean,
    premiumMatch?: (building: SemanticBuilding) => boolean,
    ownership?: BuildingRenderOwnership
  ): void {
    const tiles = this.groundTilesFor(tile);
    if (!this.ground.areTilesReady(tiles)) {
      this.lifecycle.groundDeferrals += 1;
      this.groundSettled.delete(key);
      const deferred: DeferredAdmission = { key, tile, osmTilesetHealthy, premiumMatch, ownership };
      this.awaitingGround.set(key, deferred);
      void this.ground.ensureTiles(tiles).then(() => {
        if (this.awaitingGround.get(key) === deferred) this.groundSettled.add(key);
      });
      return;
    }
    this.awaitingGround.delete(key);
    this.groundSettled.delete(key);
    const admissionStarted = performance.now();
    this.lifecycle.admissionAttempts += 1;
    try {
      this.activateTileUnmeasured(key, tile, osmTilesetHealthy, premiumMatch, ownership);
    } finally {
      if (this.pendingGeometryStartedAt !== null) {
        this.recordTiming(this.lifecycle.phases.geometry, this.pendingGeometryStartedAt);
        this.pendingGeometryStartedAt = null;
      }
      this.recordTiming(this.lifecycle.admission, admissionStarted);
    }
  }

  /** Complete one admission whose ground heights have arrived; call once per frame. */
  pumpDeferredAdmissions(): boolean {
    for (const key of this.groundSettled) {
      this.groundSettled.delete(key);
      const deferred = this.awaitingGround.get(key);
      if (!deferred) continue;
      this.activateTile(key, deferred.tile, deferred.osmTilesetHealthy, deferred.premiumMatch, deferred.ownership);
      return true;
    }
    return false;
  }

  get deferredAdmissions(): number {
    return this.awaitingGround.size;
  }

  private groundTilesFor(tile: BuildingGraphTile): TileAddress[] {
    let tiles = this.groundTiles.get(tile);
    if (!tiles) {
      const anchors: { longitude: number; latitude: number }[] = [];
      for (const building of tile.buildings) {
        const anchor = building.footprint.polygons[0]?.outer[0];
        if (anchor) anchors.push(anchor);
      }
      for (const part of tile.parts) {
        const anchor = part.footprint.polygons[0]?.outer[0];
        if (anchor) anchors.push(anchor);
      }
      tiles = groundTilesForPoints(anchors);
      this.groundTiles.set(tile, tiles);
    }
    return tiles;
  }

  private activateTileUnmeasured(
    key: string,
    tile: BuildingGraphTile,
    osmTilesetHealthy: boolean,
    premiumMatch?: (building: SemanticBuilding) => boolean,
    ownership?: BuildingRenderOwnership
  ): void {
    const identitiesStartedAt = performance.now();
    const disowned = ownership?.disowned;
    // The semantic tile object is replaced whenever its contents change, so its
    // reference is an exact revision key. Camera, time, quality and premium
    // health never replace it, so none of them invalidate this cache; a WeakMap
    // also releases the entry when the tile leaves semantic residency.
    let admissionData = this.admissionCache.get(tile);
    if (admissionData) {
      this.lifecycle.identityCacheHits += 1;
      this.lifecycle.rankCacheHits += 1;
    } else {
      this.lifecycle.identityCacheMisses += 1;
      this.lifecycle.rankCacheMisses += 1;
      const compiledBasicTile = tile.compiledUrban?.compilerVersion === "u1";
      const owned = tile.buildings;
      const expanded = compiledBasicTile
        ? [...owned]
        : (() => {
            const parts = new Map<string, SemanticBuildingPart[]>();
            for (const part of tile.parts) {
              const collection = parts.get(part.buildingId) ?? [];
              collection.push(part);
              parts.set(part.buildingId, collection);
            }
            return owned.flatMap((building) => {
              const buildingParts = building.parts ?? parts.get(building.id) ?? [];
              return buildingParts.length > 0
                ? buildingParts.map((part) => partAsBuilding(part, building))
                : [building];
            });
          })();
      let compiledUrbanDescriptors = 0;
      let landmarkBuildings = 0;
      let urbanArchetypeBuckets: Set<string> | undefined;
      if (this.urbanConfig.enabled) {
        if (this.urbanConfig.useCompiledTiles) urbanArchetypeBuckets = new Set();
        for (const building of expanded) {
          if (!building.urban) continue;
          compiledUrbanDescriptors += 1;
          if (this.urbanConfig.useLandmarks && building.urban.landmark) landmarkBuildings += 1;
          if (this.urbanConfig.useCompiledTiles) {
            urbanArchetypeBuckets?.add(building.urban.archetype);
          }
        }
      }
      // One canonical order serves both selections; they share a comparator.
      admissionData = {
        identities: expanded,
        ranked: rankBuildingsByHeight(expanded),
        compiledUrbanDescriptors,
        landmarkBuildings,
        urbanArchetypeBuckets: urbanArchetypeBuckets ? [...urbanArchetypeBuckets].sort() : []
      };
      this.lifecycle.rankBuilds += 1;
      this.admissionCache.set(tile, admissionData);
    }
    // Canonical render ownership is applied HERE, downstream of the cache, not as part of the
    // cache key.
    //
    // Ownership changes whenever a neighbouring tile arrives or leaves, but the expensive
    // derivation above - per-building dimension inference plus a full localeCompare sort - depends
    // only on the tile's contents. Folding ownership into the cache key made that derivation rerun
    // on every handoff and cost ~20% CPU P95 on a dense-London capture. Masking afterwards is a
    // linear pass over an already-ordered array, and the overwhelmingly common case (a tile that
    // owns everything it holds) reuses the cached arrays untouched.
    const suppressed = disowned && disowned.size > 0 ? disowned : undefined;
    const identities = suppressed
      ? admissionData.identities.filter((building) => !suppressed.has(building.id))
      : admissionData.identities;
    const ranked = suppressed
      ? admissionData.ranked.filter((building) => !suppressed.has(building.id))
      : admissionData.ranked;
    this.lifecycle.duplicateAdmissionsPrevented += admissionData.identities.length - identities.length;
    const { compiledUrbanDescriptors, landmarkBuildings, urbanArchetypeBuckets } = admissionData;
    this.recordTiming(this.lifecycle.phases.identities, identitiesStartedAt);
    this.lifecycle.identitiesConstructed += identities.length;

    const tileTotalsStartedAt = performance.now();
    const otherMassing = [...this.tiles.entries()].reduce(
      (sum, [tileKey, rendered]) => sum + (tileKey === key ? 0 : rendered.massingCount),
      0
    );
    const otherStructural = [...this.tiles.entries()].reduce(
      (sum, [tileKey, rendered]) => sum + (tileKey === key ? 0 : rendered.structuralCount),
      0
    );
    const otherFull = [...this.tiles.entries()].reduce(
      (sum, [tileKey, rendered]) =>
        sum + (tileKey === key ? 0 : rendered.simpleCount + rendered.irregularCount),
      0
    );
    const otherFullVertices = [...this.tiles.entries()].reduce(
      (sum, [tileKey, rendered]) => sum + (tileKey === key ? 0 : rendered.fullVertexCost),
      0
    );
    this.recordTiming(this.lifecycle.phases.tileTotals, tileTotalsStartedAt);

    const rankingStartedAt = performance.now();
    const remainingMassing = Math.max(0, this.maximumMassingInstances - otherMassing);
    const massingIdentities = remainingMassing === 0 ? [] : ranked.slice(0, remainingMassing);
    this.lifecycle.rankingSort1Input += identities.length;
    this.lifecycle.rankingSort1Retained += massingIdentities.length;
    this.recordTiming(this.lifecycle.phases.ranking, rankingStartedAt);

    // Eligibility stays live: premium coverage has no revision to key a cache
    // on. Walking the shared order and stopping at the cap is exactly what
    // filter -> sort -> slice produced, without the second sort or the full
    // eligibility sweep. Frozen by tests/unit/buildingSelectionGolden.test.ts.
    const classificationStartedAt = performance.now();
    const remainingStructural = Math.max(0, this.maximumStructuralBuildings - otherStructural);
    const structural =
      this.massingOnly || remainingStructural === 0
        ? { selected: [] as SemanticBuilding[], inspected: 0 }
        : selectEligiblePrefix(
            ranked,
            remainingStructural,
            (building) =>
              representationForBuilding(building, {
                osmTilesetHealthy,
                proceduralEnabled: true,
                premiumMatched: premiumMatch?.(building) ?? false
              }) === "procedural"
          );
    const candidates = structural.selected;
    this.recordTiming(this.lifecycle.phases.classification, classificationStartedAt);
    this.lifecycle.identitiesClassified += structural.inspected;
    this.lifecycle.structuralAvailable += this.massingOnly ? 0 : identities.length;
    this.lifecycle.structuralInspected += structural.inspected;
    this.lifecycle.representationCalls += structural.inspected;
    this.lifecycle.rankingSort2Retained += candidates.length;

    const signatureStartedAt = performance.now();
    const massingSignature = candidateSignatureFor(massingIdentities);
    const candidateSignature = `${massingSignature}:${candidateSignatureFor(candidates)}`;
    this.recordTiming(this.lifecycle.phases.signature, signatureStartedAt);
    const previous = this.tiles.get(key);
    if (previous?.candidateSignature === candidateSignature) {
      this.lifecycle.unchangedAdmissions += 1;
      return;
    }
    if (this.drawSuppressed) return;
    this.pendingGeometryStartedAt = performance.now();
    // Premium coverage only owns the close representation. Its tile refinement
    // may alter `candidates`, but the semantic massing identities are unchanged.
    // Preserve that already-uploaded GLB so a detail handoff cannot churn the
    // persistent city-existence layer on the main thread.
    const preserveMassing = previous?.massingSignature === massingSignature;
    this.deactivateTile(key, preserveMassing);

    const allPoints = identities.flatMap((building) =>
      building.footprint.polygons.flatMap((polygon) => polygon.outer)
    );
    if (allPoints.length === 0) {
      this.setRenderedTile(key, {
        irregularChunks: 0,
        buildingCount: 0,
        simpleCount: 0,
        irregularCount: 0,
        generatedCount: 0,
        massingCount: 0,
        structuralCount: 0,
        fullVertexCost: 0,
        massingSignature,
        candidateSignature,
        obstructionProfiles: [],
        compiledUrbanDescriptors,
        landmarkBuildings,
        urbanArchetypeBuckets
      });
      this.lifecycle.admissions += 1;
      return;
    }
    const originLongitude =
      allPoints.reduce((sum, point) => sum + point.longitude, 0) / allPoints.length;
    const originLatitude =
      allPoints.reduce((sum, point) => sum + point.latitude, 0) / allPoints.length;
    const originHeight = this.ground.sample(originLongitude, originLatitude) ?? 0;
    const cosLatitude = Math.cos(CesiumMath.toRadians(originLatitude));
    const simpleBuildings: BuildingInstance[] = [];
    const massingBuildings: BuildingInstance[] = [];
    const structuralBuildings: BuildingInstance[] = [];
    const irregularBuildings: IrregularBuildingInstance[] = [];
    const proceduralIds = new Set(candidates.map((building) => building.id));
    const obstruction = new BillboardCollection({ scene: this.viewer.scene });
    const obstructionProfiles: BuildingObstructionProfile[] = [];

    for (const building of massingIdentities) {
      const dimensions = inferBuildingDimensions(building);
      const center = centroid(building);
      const fit = fitSimpleBuilding(building);
      const terrain = footprintGround(
        this.ground,
        building.footprint.polygons[0]?.outer ?? [],
        this.ground.sample(center.longitude, center.latitude) ?? originHeight
      );
      const stableSeed =
        [...building.id].reduce(
          (hash, character) => Math.imul(hash ^ character.charCodeAt(0), 16_777_619),
          2_166_136_261
        ) >>> 0;
      const minHeight = Math.max(0, building.minHeightMeters ?? (building.minFloor ?? 0) * 3.1);
      const proxy: BuildingInstance = {
        eastMeters: (center.longitude - originLongitude) * 111_320 * cosLatitude,
        northMeters: (center.latitude - originLatitude) * 110_540,
        baseHeightMeters: terrain - originHeight + minHeight,
        widthMeters: Math.max(2, fit.widthMeters),
        depthMeters: Math.max(2, fit.depthMeters),
        heightMeters: Math.max(2.5, dimensions.heightMeters - minHeight),
        headingRadians: fit.headingRadians,
        stableSeed,
        archetypeCode: archetypeCode(building),
        numFloors: dimensions.numFloors,
        styleCode: building.facadeMaterial?.includes("brick")
          ? 2
          : building.facadeMaterial?.includes("stucco")
            ? 1
            : 0
      };
      massingBuildings.push(proxy);
      // Premium controls the closest representation only. Its semantic
      // identity and cheap mass remain resident, so de-refinement cannot punch
      // a skyline hole at medium/far range.
      if (!proceduralIds.has(building.id)) continue;
      structuralBuildings.push({ ...proxy });
      const obstructionProfile = buildingObstructionProfile(building);
      if (obstructionProfile.eligible) {
        const vertices = building.footprint.polygons[0]?.outer ?? [];
        for (let lightIndex = 0; lightIndex < obstructionProfile.lightCount; lightIndex += 1) {
          const anchor =
            lightIndex === 0 || vertices.length === 0
              ? center
              : vertices[
                  Math.min(
                    vertices.length - 1,
                    Math.floor((lightIndex * vertices.length) / obstructionProfile.lightCount)
                  )
                ];
          obstruction.add({
            position: Cartesian3.fromDegrees(
              anchor.longitude,
              anchor.latitude,
              terrain + obstructionProfile.heightMeters + 1.5
            ),
            image: obstructionSprite(),
            width: 5,
            height: 5,
            color: Color.RED.withAlpha(0),
            heightReference: HeightReference.NONE,
            disableDepthTestDistance: 20_000,
            distanceDisplayCondition: new DistanceDisplayCondition(0, this.obstructionDetailRadius)
          });
          obstructionProfiles.push(obstructionProfile);
        }
      }
      const generated = building.sources.some((source) =>
        source.dataset.includes("synthetic fallback")
      );
      if (fit.simple && (resolveRoof(building).shape === "flat" || generated)) {
        simpleBuildings.push({
          eastMeters: (center.longitude - originLongitude) * 111_320 * cosLatitude,
          northMeters: (center.latitude - originLatitude) * 110_540,
          baseHeightMeters: terrain - originHeight + minHeight,
          widthMeters: fit.widthMeters,
          depthMeters: fit.depthMeters,
          heightMeters: Math.max(1, dimensions.heightMeters - minHeight),
          headingRadians: fit.headingRadians,
          stableSeed,
          archetypeCode: archetypeCode(building),
          numFloors: dimensions.numFloors,
          styleCode: building.facadeMaterial?.includes("brick")
            ? 2
            : building.facadeMaterial?.includes("stucco")
              ? 1
              : 0
        });
        continue;
      }
      irregularBuildings.push({
        building,
        baseHeightMeters: terrain - originHeight,
        stableSeed,
        archetypeCode: archetypeCode(building),
        styleCode: building.facadeMaterial?.includes("brick") ? 2 : 0
      });
    }

    if (massingBuildings.length > 0 && !preserveMassing) {
      this.lifecycle.tierChanges.massing.admissions += 1;
      void this.simple
        .loadChunk({
          id: `${key}:massing`,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: massingBuildings,
          minimumDrawDistanceMeters: DEFAULT_BUILDING_WORLD_RADII.structuralRadius * 0.86,
          maximumDrawDistanceMeters: DEFAULT_BUILDING_WORLD_RADII.massingRadius,
          generatedMassing: true,
          representationTier: "massing"
        })
        .catch((error) => reportChunkError(`Unable to build massing tile ${key}.`, error));
    }
    if (structuralBuildings.length > 0) {
      this.lifecycle.tierChanges.structural.admissions += 1;
      void this.simple
        .loadChunk({
          id: `${key}:structural`,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: structuralBuildings,
          maximumDrawDistanceMeters: DEFAULT_BUILDING_WORLD_RADII.structuralRadius,
          generatedMassing: false,
          representationTier: "structural"
        })
        .catch((error) => reportChunkError(`Unable to build structural tile ${key}.`, error));
    }
    const remainingFull = Math.max(0, this.maximumFullBuildings - otherFull);
    const fullVertexBudget = Math.max(0, this.maximumBuildingVertices - otherFullVertices);
    let remainingFullVertices = fullVertexBudget;
    const admittedSimple = simpleBuildings.slice(
      0,
      Math.min(remainingFull, Math.floor(remainingFullVertices / 24))
    );
    remainingFullVertices -= admittedSimple.length * 24;
    if (admittedSimple.length > 0) {
      this.lifecycle.tierChanges.full.admissions += 1;
      void this.simple
        .loadChunk({
          id: `${key}:full:simple`,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: admittedSimple,
          maximumDrawDistanceMeters: DEFAULT_BUILDING_WORLD_RADII.fullGeometryRadius,
          generatedMassing: false,
          representationTier: "full"
        })
        .catch((error) => reportChunkError(`Unable to build full simple tile ${key}.`, error));
    }
    const remainingIrregular = Math.max(0, remainingFull - admittedSimple.length);
    const admittedIrregular: IrregularBuildingInstance[] = [];
    for (const irregular of irregularBuildings.slice(0, remainingIrregular)) {
      const footprintVertices = irregular.building.footprint.polygons.reduce(
        (sum, polygon) =>
          sum +
          Math.max(0, polygon.outer.length - 1) +
          (polygon.holes ?? []).reduce(
            (holeSum, hole) => holeSum + Math.max(0, hole.length - 1),
            0
          ),
        0
      );
      // Conservative proxy for duplicated wall, roof, normal and bevel vertices.
      const vertexCost = Math.max(24, footprintVertices * 12);
      if (vertexCost > remainingFullVertices) continue;
      admittedIrregular.push(irregular);
      remainingFullVertices -= vertexCost;
    }
    const irregularChunks = Math.ceil(admittedIrregular.length / MAX_IRREGULAR_BUILDINGS_PER_CHUNK);
    for (let chunkIndex = 0; chunkIndex < irregularChunks; chunkIndex += 1) {
      const chunk = admittedIrregular.slice(
        chunkIndex * MAX_IRREGULAR_BUILDINGS_PER_CHUNK,
        (chunkIndex + 1) * MAX_IRREGULAR_BUILDINGS_PER_CHUNK
      );
      this.lifecycle.tierChanges.full.admissions += 1;
      void this.simple
        .loadChunk({
          id: `${key}:full:irregular:${chunkIndex}`,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: [],
          irregularBuildings: chunk,
          maximumDrawDistanceMeters: DEFAULT_BUILDING_WORLD_RADII.fullGeometryRadius,
          generatedMassing: false,
          representationTier: "full"
        })
        .catch((error) =>
          reportChunkError(`Unable to build irregular building tile ${key}:${chunkIndex}.`, error)
        );
    }
    const hasObstruction = obstruction.length > 0;
    if (hasObstruction) this.viewer.scene.primitives.add(obstruction);
    else obstruction.destroy();
    this.setRenderedTile(key, {
      irregularChunks,
      buildingCount: identities.length,
      simpleCount: admittedSimple.length,
      irregularCount: admittedIrregular.length,
      generatedCount: candidates.filter((building) =>
        building.sources.some((source) => source.dataset.includes("synthetic fallback"))
      ).length,
      massingCount: massingBuildings.length,
      structuralCount: structuralBuildings.length,
      fullVertexCost: fullVertexBudget - remainingFullVertices,
      massingSignature,
      candidateSignature,
      obstruction: hasObstruction ? obstruction : undefined,
      obstructionProfiles,
      compiledUrbanDescriptors,
      landmarkBuildings,
      urbanArchetypeBuckets
    });
    this.lifecycle.admissions += 1;
  }

  deactivateTile(key: string, preserveMassing = false): void {
    this.awaitingGround.delete(key);
    this.groundSettled.delete(key);
    const removalStarted = performance.now();
    this.lifecycle.removalAttempts += 1;
    const tile = this.tiles.get(key);
    try {
      if (!preserveMassing) {
        this.simple.unloadChunk(`${key}:massing`);
        if ((tile?.massingCount ?? 0) > 0) this.lifecycle.tierChanges.massing.removals += 1;
      }
      this.simple.unloadChunk(`${key}:structural`);
      if ((tile?.structuralCount ?? 0) > 0) {
        this.lifecycle.tierChanges.structural.removals += 1;
      }
      this.simple.unloadChunk(`${key}:full:simple`);
      if ((tile?.simpleCount ?? 0) > 0) this.lifecycle.tierChanges.full.removals += 1;
      if (tile?.obstruction) this.viewer.scene.primitives.remove(tile.obstruction);
      for (let chunkIndex = 0; chunkIndex < (tile?.irregularChunks ?? 0); chunkIndex += 1) {
        this.simple.unloadChunk(`${key}:full:irregular:${chunkIndex}`);
        this.lifecycle.tierChanges.full.removals += 1;
      }
      if (tile) this.lifecycle.removals += 1;
      if (tile) {
        this.trackCurrentTile(tile, -1);
        this.tiles.delete(key);
      }
    } finally {
      this.recordTiming(this.lifecycle.removal, removalStarted);
    }
  }

  updateNight(state: NightLightingState): void {
    this.simple.setNightState(state);
    if (!this.obstructionVisible) return;
    const nowMs = performance.now();
    if (nowMs - this.lastObstructionUpdateMs < 100) return;
    this.lastObstructionUpdateMs = nowMs;
    const simulationSeconds = state.localTimeHours * 3_600;
    for (const tile of this.tiles.values()) {
      if (!tile.obstruction) continue;
      for (let index = 0; index < tile.obstructionProfiles.length; index += 1) {
        const profile = tile.obstructionProfiles[index];
        const intensity = obstructionLightIntensity(profile, simulationSeconds) * state.nightFactor;
        tile.obstruction.get(index).color = (
          profile.whiteStrobe ? Color.WHITE : Color.RED
        ).withAlpha(intensity);
      }
    }
  }

  setUploadBudget(uploadsPerFrame: number): void {
    this.simple.setUploadBudget(uploadsPerFrame);
  }

  setDetailBudget(detail: number): void {
    this.simple.setDetailBudget(detail);
  }

  setGeneratedMassingRadius(radiusMeters: number): void {
    this.simple.setGeneratedMassingRadius(radiusMeters);
  }

  setRepresentationRadii(input: {
    massingRadius: number;
    structuralRadius: number;
    fullGeometryRadius: number;
  }): void {
    this.simple.setRepresentationRadii(input);
  }

  setRepresentationCaps(input: {
    maxMassingInstances: number;
    maxStructuralBuildings: number;
    maxFullBuildings: number;
    maxBuildingVertices: number;
  }): void {
    this.maximumMassingInstances = Math.max(1_000, Math.floor(input.maxMassingInstances));
    this.maximumStructuralBuildings = Math.max(100, Math.floor(input.maxStructuralBuildings));
    this.maximumFullBuildings = Math.max(25, Math.floor(input.maxFullBuildings));
    this.maximumBuildingVertices = Math.max(50_000, Math.floor(input.maxBuildingVertices));
  }

  setObstructionDetailRadius(radius: number): void {
    const next = Math.max(1_000, radius);
    if (Math.abs(next - this.obstructionDetailRadius) < 1_000) return;
    this.obstructionDetailRadius = next;
    for (const tile of this.tiles.values()) {
      if (!tile.obstruction) continue;
      for (let index = 0; index < tile.obstruction.length; index += 1) {
        tile.obstruction.get(index).distanceDisplayCondition = new DistanceDisplayCondition(
          0,
          next
        );
      }
    }
  }

  setVisibility(simple: boolean, irregular: boolean, obstruction = simple): void {
    if (
      simple === this.simpleVisible &&
      irregular === this.irregularVisible &&
      obstruction === this.obstructionVisible
    )
      return;
    this.simpleVisible = simple;
    this.irregularVisible = irregular;
    this.obstructionVisible = obstruction;
    this.simple.setVisibility(simple, irregular);
    for (const tile of this.tiles.values())
      if (tile.obstruction) tile.obstruction.show = obstruction;
  }

  setTierVisibility(input: { massing: boolean; structural: boolean; full: boolean }): void {
    this.simple.setTierVisibility(input);
  }

  get stats(): ProceduralBuildingStats {
    let buildings = 0;
    let simpleInstances = 0;
    let irregularBuildings = 0;
    let generatedBuildings = 0;
    let massingInstances = 0;
    let structuralBuildings = 0;
    let fullBuildings = 0;
    let batches = 0;
    let obstructionLights = 0;
    let compiledUrbanDescriptors = 0;
    let landmarkBuildings = 0;
    const urbanArchetypeBuckets = new Set<string>();
    for (const tile of this.tiles.values()) {
      buildings += tile.buildingCount;
      simpleInstances += tile.simpleCount;
      irregularBuildings += tile.irregularCount;
      generatedBuildings += tile.generatedCount;
      massingInstances += tile.massingCount;
      structuralBuildings += tile.structuralCount;
      fullBuildings += tile.simpleCount + tile.irregularCount;
      batches +=
        Number(tile.massingCount > 0) +
        Number(tile.structuralCount > 0) +
        Number(tile.simpleCount > 0) +
        tile.irregularChunks;
      obstructionLights += tile.obstruction?.length ?? 0;
      compiledUrbanDescriptors += tile.compiledUrbanDescriptors;
      landmarkBuildings += tile.landmarkBuildings;
      for (const archetype of tile.urbanArchetypeBuckets) urbanArchetypeBuckets.add(archetype);
    }
    const chunks = this.simple.stats;
    return {
      urbanMode: this.urbanConfig.mode,
      compiledUrbanDescriptors,
      landmarkBuildings,
      urbanArchetypeBuckets: urbanArchetypeBuckets.size,
      tiles: this.tiles.size,
      buildings,
      simpleInstances,
      irregularBuildings,
      generatedBuildings,
      blueprintBuildings: buildings,
      massingInstances,
      structuralBuildings,
      fullBuildings,
      drawBatches: batches,
      residentChunks: chunks.residentChunks,
      pendingChunks: chunks.pendingChunks,
      workerQueue: chunks.workerQueue,
      gpuUploadQueue: chunks.gpuUploadQueue,
      vertices: chunks.vertices,
      triangles: chunks.triangles,
      glbBytes: chunks.glbBytes,
      obstructionLights,
      workerMaxMs: chunks.workerMaxMs,
      uploadMaxMs: chunks.uploadMaxMs,
      transferredBytes: chunks.transferredBytes,
      uploadsInFlight: chunks.uploadsInFlight
    };
  }

  get queueDepth() {
    return this.simple.queueDepth;
  }

  /** Constant-time cumulative renderer admission/removal attribution. */
  get lifecycleTelemetry(): ProceduralBuildingLifecycleTelemetry {
    return {
      ...this.lifecycle,
      admission: { ...this.lifecycle.admission },
      removal: { ...this.lifecycle.removal },
      tierChanges: {
        massing: { ...this.lifecycle.tierChanges.massing },
        structural: { ...this.lifecycle.tierChanges.structural },
        full: { ...this.lifecycle.tierChanges.full }
      },
      current: {
        ...this.lifecycle.current,
        massing: { ...this.lifecycle.current.massing },
        structural: { ...this.lifecycle.current.structural },
        full: { ...this.lifecycle.current.full }
      }
    };
  }

  /** Constant-time worker/upload/chunk attribution from the backing manager. */
  get chunkLifecycleTelemetry(): BuildingChunkLifecycleTelemetry {
    return this.simple.lifecycleTelemetry;
  }

  /**
   * Release every rendered representation without tearing the renderer down.
   *
   * Used when a player switches the whole Overture city off: hiding it would leave every chunk
   * resident on the GPU, which is not what "off" should mean. Re-enabling re-admits from the
   * resident semantic tiles, so nothing is lost - only the render products are discarded.
   */
  clearAll(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
    this.awaitingGround.clear();
    this.groundSettled.clear();
  }

  destroy(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
    this.awaitingGround.clear();
    this.groundSettled.clear();
    this.simple.destroy();
  }

  private recordTiming(telemetry: ProceduralBuildingTimingTelemetry, startedAt: number): void {
    const elapsed = Math.max(0, performance.now() - startedAt);
    telemetry.count += 1;
    telemetry.lastMs = elapsed;
    telemetry.totalMs += elapsed;
    telemetry.maxMs = Math.max(telemetry.maxMs, elapsed);
  }

  private setRenderedTile(key: string, tile: RenderedBuildingTile): void {
    this.tiles.set(key, tile);
    this.trackCurrentTile(tile, 1);
  }

  private trackCurrentTile(tile: RenderedBuildingTile, direction: 1 | -1): void {
    const current = this.lifecycle.current;
    current.activeTiles += direction;
    current.activeBuildings += direction * tile.buildingCount;
    current.massing.buildings += direction * tile.massingCount;
    current.massing.chunks += direction * Number(tile.massingCount > 0);
    current.structural.buildings += direction * tile.structuralCount;
    current.structural.chunks += direction * Number(tile.structuralCount > 0);
    current.full.buildings += direction * (tile.simpleCount + tile.irregularCount);
    current.full.chunks += direction * (Number(tile.simpleCount > 0) + tile.irregularChunks);
  }
}
