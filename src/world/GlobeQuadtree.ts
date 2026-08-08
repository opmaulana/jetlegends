import * as THREE from "three";
import { renderFrameRotation } from "../game/FloatingOrigin";
import {
  geodeticToECEF,
  ecefToGeodetic,
  ecefToENU,
  mercatorGlobalPixel,
  WGS84_A,
  WGS84_B,
  type GeodeticCoord,
  type ECEFCoord
} from "./GeoCoordinates";
import type { EarthTileProvider, TileKey, TerrainTileData } from "./EarthTileProvider";
import type { FloatingOrigin } from "../game/FloatingOrigin";
import { bindTerrainSurfaceTexture, createTerrainMaterial } from "./biome/TerrainMaterial";
import { aridity } from "./climate/Climate";
import { ForestSystem } from "./ForestSystem";
import type { QualityPreset } from "../game/store";
import { RealSurfaceProvider, surfaceUvForLatLon } from "./RealSurfaceProvider";
import { PopulationDensityProvider } from "./PopulationDensityProvider";
import { SettlementSystem } from "./SettlementSystem";

// ═══════════════════════════════════════════════════════════════════════════════
// Budget & Configuration
// ═══════════════════════════════════════════════════════════════════════════════

/** Work limits, all per frame. Nothing here may be exceeded in a single update. */
export interface QuadtreeBudget {
  /** Maximum quadtree nodes visited during traversal. */
  traversal: number;
  /** Maximum tile meshes generated and uploaded. */
  builds: number;
  /** Maximum near-field forest instance batches generated after terrain. */
  treeBuilds: number;
  /** Maximum tiles allowed resident before the LRU starts evicting. */
  residentTiles: number;
  /** Maximum outstanding async generations. */
  concurrentLoads: number;
}

export const DEFAULT_BUDGET: QuadtreeBudget = {
  traversal: 320,
  // Mesh creation is synchronous, so this bounds per-frame CPU; the network
  // fetch inside a build is async and bounded separately by concurrentLoads.
  builds: 6,
  treeBuilds: 1,
  residentTiles: 512,
  concurrentLoads: 12
};

export interface QuadtreeStats {
  residentTiles: number;
  desiredTiles: number;
  queued: number;
  building: number;
  nodesVisited: number;
  traversalMs: number;
  buildMs: number;
  evictions: number;
  rebases: number;
  visibleTiles: number;
  /**
   * Deepest zoom level currently being drawn, or -1 if nothing is.
   *
   * This is the number that says whether the player is actually seeing the DEM
   * they paid to download. Tile counts and queue depths can all look healthy
   * while the globe sits two levels coarser than it should, and the difference
   * between zoom 10 and zoom 12 is the difference between smooth hills and
   * real mountains.
   */
  deepestVisibleZoom: number;
  horizonCulled: number;
  frustumCulled: number;
  surfaceLoading: number;
  surfaceReady: number;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Tile Lifecycle State Machine
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Every tile has an explicit lifecycle state. Visibility and desire are tracked
 * separately — the state machine guarantees that parents remain visible until
 * their children are ready, and children become visible atomically.
 */
export const enum TileState {
  /** Not yet requested; exists only as a traversal concept. */
  UNREQUESTED = 0,
  /** Queued for generation, awaiting a build slot. */
  QUEUED = 1,
  /** Actively being generated (async). */
  BUILDING = 2,
  /** Geometry built and uploaded but not yet shown (awaiting handoff). */
  READY = 3,
  /** Currently rendered. */
  VISIBLE = 4,
  /** Children have taken over; this tile is hidden but cached for merge-back. */
  RETIRING = 5,
  /** No longer needed, candidate for disposal. */
  EVICTABLE = 6,
  /** Generation failed; retryable on next request. */
  FAILED = 7
}

interface TileBounds {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

/**
 * Full state for one managed tile in the quadtree.
 *
 * This replaces the old ResidentTile and DesiredTile. Every tile that has
 * ever been requested or built lives here until evicted.
 */
interface ManagedTile {
  key: TileKey;
  keyString: string;
  bounds: TileBounds;
  centerGeo: GeodeticCoord;
  centerECEF: ECEFCoord;
  state: TileState;

  /** The three.js Mesh, set once READY. */
  mesh: THREE.Mesh | null;
  /** Forest is a separately budgeted, optional stage after terrain becomes READY. */
  treeBuilt: boolean;
  settlementState: "none" | "loading" | "ready" | "failed";
  surfaceState: "none" | "loading" | "ready" | "failed";
  surfaceTexture: THREE.Texture | null;
  /** 0..1 synchronized visual handoff from procedural classification to imagery. */
  surfaceBlend: number;

  /** Frame number this tile was last wanted by traversal. Drives LRU. */
  lastUsed: number;

  /**
   * Frame number this tile last survived horizon *and* frustum culling, i.e.
   * last covered ground the camera can actually see.
   *
   * Distinct from `lastUsed` on purpose. `lastUsed` is stamped before culling,
   * so a tile behind the planet or outside the view still counts as "visited"
   * and stays alive in the LRU — but it is never queued for a build, because
   * culling skips that. Gating the parent/child handoff on `lastUsed` therefore
   * marks off-screen children as required forever while they can never become
   * ready, so no parent ever retires and coarse geometry is drawn on top of the
   * fine geometry that replaced it.
   */
  lastVisible: number;

  /** Parent tile key string, or null for roots. */
  parentKey: string | null;

  /** Keys of the four child tiles, if refinement has been requested. */
  childKeys: string[];

  /**
   * Bitmask: which children are required to cover the visible portion.
   * Bit 0 = child(0,0), bit 1 = child(1,0), bit 2 = child(0,1), bit 3 = child(1,1).
   */
  requiredChildrenMask: number;

  /** Bitmask: which children have reached READY or VISIBLE state. */
  readyChildrenMask: number;

  /**
   * Persistent refinement intent. True = this node wants to be split into
   * children. Persists across frames so the traversal budget does not cause
   * oscillation.
   */
  wantsRefine: boolean;

  /** Distance from observer, metres. Updated each traversal. */
  distance: number;

  /** Last computed SSE value. */
  sse: number;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════════════════════════════

const ZOOM_MIN = 2;
const ZOOM_MAX = 14;
/** Sentinel is the planetary base at altitude, so even coarse globe tiles use it. */
const SURFACE_IMAGERY_MIN_ZOOM = 2;
/** Keep recently covered terrain alive across rapid camera/frustum changes. */
const VISIBILITY_GRACE_FRAMES = 12;
const SURFACE_BACKGROUND_BUILDS = 4;
const SURFACE_BACKGROUND_CONCURRENT = 8;

/** Coarse 360-degree safety coverage; deeper detail remains view-dependent. */
export function panoramaZoomForAltitude(altitudeAboveGround: number): number {
  if (altitudeAboveGround > 100_000) return 3;
  if (altitudeAboveGround > 20_000) return 4;
  return 5;
}

/** Deepest DEM/geometry level permitted at the current height above ground. */
export function zoomCeilingForAltitude(altitudeAboveGround: number): number {
  if (altitudeAboveGround > 400_000) return 4;
  if (altitudeAboveGround > 100_000) return 6;
  if (altitudeAboveGround > 40_000) return 8;
  if (altitudeAboveGround > 15_000) return 10;
  if (altitudeAboveGround > 5_000) return 12;
  if (altitudeAboveGround > 1_500) return 13;
  return ZOOM_MAX;
}

/**
 * Satellite pixels are macro colour, not ground-level material detail. Fade
 * them out near the surface so procedural rock/soil/canopy detail takes over.
 */
export function surfaceInfluenceForAltitude(altitudeAboveGround: number): number {
  // Even at runway height, observed pixels provide macro colour and land-use
  // boundaries. They never become the material itself: the remaining 72% is
  // procedural rock/soil/canopy, triplanar grain, slope, snow and hydrology.
  // The old zero made humid lowlands render as an undifferentiated pale sheet
  // until the aircraft climbed, despite a good aerial tile already being
  // resident underneath.
  if (altitudeAboveGround <= 250) return 0.28;
  if (altitudeAboveGround < 1_500) {
    return THREE.MathUtils.lerp(
      0.28,
      0.52,
      THREE.MathUtils.smoothstep(altitudeAboveGround, 250, 1_500)
    );
  }
  if (altitudeAboveGround < 5_000) {
    return THREE.MathUtils.lerp(
      0.52,
      0.86,
      THREE.MathUtils.smoothstep(altitudeAboveGround, 1_500, 5_000)
    );
  }
  if (altitudeAboveGround < 15_000) {
    return THREE.MathUtils.lerp(
      0.86,
      0.985,
      THREE.MathUtils.smoothstep(altitudeAboveGround, 5_000, 15_000)
    );
  }
  if (altitudeAboveGround < 40_000) {
    return THREE.MathUtils.lerp(
      0.9,
      0.985,
      THREE.MathUtils.smoothstep(altitudeAboveGround, 15_000, 40_000)
    );
  }
  return 1;
}

/**
 * SSE thresholds. A tile is refined when its screen-space error exceeds the
 * split threshold; it is merged back only when SSE drops below the merge
 * threshold. The gap prevents oscillation near boundaries.
 */
const SSE_SPLIT_THRESHOLD = 5.0;
const SSE_MERGE_THRESHOLD = 3.0;

/**
 * Geometric error per zoom level: the maximum terrain error a tile at this zoom
 * can contain, in metres. Each zoom level halves the tile span, so geometric
 * error halves too. Base error at zoom 0 = ~8000 m (Everest scale).
 */
function geometricErrorForZoom(zoom: number): number {
  return 8000 / Math.pow(2, zoom);
}

/**
 * How much a corridor sample's effective distance is inflated at the far end of
 * the prediction window. 0 = the whole corridor is treated as if the aircraft
 * were already there; higher values bias the build budget toward the near term.
 */
const CORRIDOR_LEAD_PENALTY = 1.5;

/** Skirt depth constraints. */
const SKIRT_DEPTH_FRACTION = 0.5;
const SKIRT_MIN_DEPTH = 2;
const SKIRT_MAX_DEPTH = 200;

// ═══════════════════════════════════════════════════════════════════════════════
// GlobeQuadtree
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Spherical globe terrain with a formal tile lifecycle.
 *
 * Terrain lives on the WGS84 ellipsoid: every vertex is (lat, lon, elevation) ->
 * ECEF -> ENU, so the surface is geometrically curved. There is no flat plane
 * anywhere in this file and no shader trick faking a horizon.
 *
 * -- Tile Lifecycle --
 * Each tile has an explicit state: UNREQUESTED -> QUEUED -> BUILDING -> READY ->
 * VISIBLE -> RETIRING -> EVICTABLE. The critical invariant: a parent MUST remain
 * VISIBLE until the children that replace its visible coverage reach READY.
 * Children then become VISIBLE atomically and the parent transitions to RETIRING.
 *
 * -- Execution Model --
 * Traversal, generation and upload are three separate bounded stages:
 *   traverse (capped) -> refinement decisions -> priority queue -> N builds/frame
 * Refinement decisions persist across frames (hysteresis) so the traversal
 * budget advances a stable process rather than recomputing an independent
 * incomplete desired set every frame.
 */
export class GlobeQuadtree {
  readonly group = new THREE.Group();

  private readonly provider: EarthTileProvider;
  private readonly origin: FloatingOrigin;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly hydrologyTexture?: THREE.DataArrayTexture;
  private readonly forest: ForestSystem;
  private readonly settlements: SettlementSystem;
  private readonly population = new PopulationDensityProvider();
  private readonly surfaceProvider: RealSurfaceProvider | null;

  /** Every tile that has been requested, built, or is cached. */
  private readonly tiles = new Map<string, ManagedTile>();

  /** Keys of tiles currently being generated (async). */
  private readonly pending = new Set<string>();

  /** Priority queue: tiles needing generation, nearest first. */
  private queue: ManagedTile[] = [];

  private inFlight = 0;
  private surfaceInFlight = 0;
  private settlementInFlight = 0;
  /** Invalidates async completions across teleports/clear(). */
  private generation = 0;
  private frame = 0;
  private budget: QuadtreeBudget;
  private surfaceTargetZoom = ZOOM_MAX;
  private surfaceInfluence = 0;
  private surfaceRangeMetres = 100_000;

  /** Camera state cached each frame for SSE and frustum calculations. */
  private viewportHeight = 1080;
  private fovRadians = 1.1;
  private readonly frustum = new THREE.Frustum();
  private readonly frustumMatrix = new THREE.Matrix4();

  private readonly stats: QuadtreeStats = {
    residentTiles: 0,
    desiredTiles: 0,
    queued: 0,
    building: 0,
    nodesVisited: 0,
    traversalMs: 0,
    buildMs: 0,
    evictions: 0,
    rebases: 0,
    visibleTiles: 0,
    deepestVisibleZoom: -1,
    horizonCulled: 0,
    frustumCulled: 0,
    surfaceLoading: 0,
    surfaceReady: 0
  };

  /** Predicted trajectory samples, soonest first. Rebuilt each update(). */
  private readonly corridor: ECEFCoord[] = [];

  /** Scratch, reused every traversal to avoid per-frame allocation. */
  private readonly scratchGeo: GeodeticCoord = { latitude: 0, longitude: 0, altitude: 0 };
  private readonly scratchSphere = new THREE.Sphere();

  constructor(
    provider: EarthTileProvider,
    origin: FloatingOrigin,
    budget = DEFAULT_BUDGET,
    quality: QualityPreset = "high",
    hydrologyTexture?: THREE.DataArrayTexture,
    surfaceProvider: RealSurfaceProvider | null = null
  ) {
    this.provider = provider;
    this.origin = origin;
    this.budget = budget;
    this.hydrologyTexture = hydrologyTexture;
    this.material = createTerrainMaterial(hydrologyTexture);
    this.surfaceProvider = surfaceProvider;
    this.forest = new ForestSystem(quality);
    this.settlements = new SettlementSystem(quality);
    this.group.name = "globe-terrain";
  }

  get statistics(): Readonly<QuadtreeStats> {
    return this.stats;
  }

  get providerName(): string {
    return this.provider.name;
  }

  setBudget(budget: Partial<QuadtreeBudget>): void {
    this.budget = { ...this.budget, ...budget };
  }

  applyPreset(quality: QualityPreset): void {
    this.forest.applyPreset(quality);
    this.settlements.applyPreset(quality);
    // Rebuild lazily under the tree budget; lowering quality also removes the
    // now-over-budget batches immediately.
    for (const tile of this.tiles.values()) {
      if (tile.mesh) this.forest.removeFromTile(tile.mesh);
      if (tile.mesh) this.settlements.removeFromTile(tile.mesh);
      tile.treeBuilt = false;
      tile.settlementState = "none";
    }
  }

  /**
   * Provide camera parameters for SSE calculation and frustum culling.
   * Called each frame before update().
   */
  setCamera(camera: THREE.PerspectiveCamera): void {
    // Falls back to the constructed default outside a browser (tests, workers).
    if (typeof window !== "undefined") {
      this.viewportHeight = Math.max(1, window.innerHeight);
    }
    this.fovRadians = THREE.MathUtils.degToRad(camera.fov);

    // Build frustum from camera projection-view matrix.
    this.frustumMatrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse
    );
    this.frustum.setFromProjectionMatrix(this.frustumMatrix);
  }

  // ---------------------------------------------------------------------------
  // Main update
  // ---------------------------------------------------------------------------

  /**
   * Advance the terrain one frame.
   *
   * `corridor` is where the aircraft is going -- at 500 kt the observer moves
   * ~250 m per second, so streaming only around the current position means the
   * ground ahead is always arriving late. Pass a single point for a static
   * observer, or an ordered trajectory (soonest first) to stream along a flight
   * path; see `setCorridorLead`.
   */
  update(observerECEF: ECEFCoord, corridor: ECEFCoord | readonly ECEFCoord[]): void {
    this.frame += 1;
    this.stats.horizonCulled = 0;
    this.stats.frustumCulled = 0;

    this.corridor.length = 0;
    if (Array.isArray(corridor)) {
      for (const point of corridor) this.corridor.push(point);
    } else {
      this.corridor.push(corridor as ECEFCoord);
    }
    if (this.corridor.length === 0) this.corridor.push(observerECEF);

    const traversalStart = performance.now();
    this.traverseAndRefine(observerECEF);
    this.stats.traversalMs = performance.now() - traversalStart;

    this.resolveVisibility();
    this.pumpQueue();
    this.pumpTargetSurfaceQueue();
    this.advanceSurfaceBlends();
    this.pumpTreeQueue();
    this.pumpSettlementQueue();
    this.evictStale();

    // Count stats.
    let visible = 0;
    let desired = 0;
    let deepest = -1;
    let surfaceLoading = 0;
    let surfaceReady = 0;
    for (const tile of this.tiles.values()) {
      if (tile.state === TileState.VISIBLE) {
        visible += 1;
        if (tile.key.zoom > deepest) deepest = tile.key.zoom;
      }
      if (tile.lastUsed === this.frame) desired += 1;
      if (tile.surfaceState === "loading") surfaceLoading += 1;
      if (tile.surfaceState === "ready") surfaceReady += 1;
    }
    this.stats.visibleTiles = visible;
    this.stats.deepestVisibleZoom = deepest;
    this.stats.desiredTiles = desired;
    this.stats.residentTiles = this.tiles.size;
    this.stats.building = this.inFlight;
    this.stats.queued = this.queue.length;
    this.stats.surfaceLoading = surfaceLoading;
    this.stats.surfaceReady = surfaceReady;
  }

  // ---------------------------------------------------------------------------
  // Traversal: decide which tiles are wanted and at what LOD
  // ---------------------------------------------------------------------------

  private traverseAndRefine(observerECEF: ECEFCoord): void {
    let visited = 0;

    // Observer altitude and horizon distance.
    const observerRadius = Math.hypot(observerECEF.x, observerECEF.y, observerECEF.z);
    const observerGeo = ecefToGeodetic(observerECEF);
    // LOD is driven by height above the actual ground, not MSL. Otherwise an
    // aircraft 500 m above Everest looks like it is cruising at 9 km and the
    // terrain can never request the deepest DEM tiles.
    const altitudeAboveGround = Math.max(
      0,
      observerGeo.altitude - this.provider.getHeightAt(observerGeo.latitude, observerGeo.longitude)
    );
    const maxZoomForAltitude = zoomCeilingForAltitude(altitudeAboveGround);
    const panoramaZoom = panoramaZoomForAltitude(altitudeAboveGround);
    this.surfaceTargetZoom = maxZoomForAltitude;
    this.surfaceInfluence = surfaceInfluenceForAltitude(altitudeAboveGround);
    // At cruise/space height the visible footprint is far larger than the old
    // fixed 100 km near-field gate. Cover the geometric horizon, capped at half
    // an Earth circumference so coarse orbital tiles can all acquire imagery.
    this.surfaceRangeMetres = Math.min(
      Math.PI * WGS84_A,
      Math.max(100_000, Math.sqrt(altitudeAboveGround * (2 * WGS84_A + altitudeAboveGround)) * 1.35)
    );

    // Observer direction for horizon culling.
    const observerNorm = Math.max(1, observerRadius);
    const observerDirX = observerECEF.x / observerNorm;
    const observerDirY = observerECEF.y / observerNorm;
    const observerDirZ = observerECEF.z / observerNorm;

    // Cosine of the angle from observer to the geometric horizon.
    // Any tile whose centre direction dotted with observer direction is less
    // than this is behind the planet.
    const cosHorizon = Math.min(1, WGS84_B / Math.max(1, observerRadius));

    const refGeo = this.origin.currentRefGeodetic;

    const stack: Array<{
      keyString: string;
      parentKey: string | null;
      coverageRequired: boolean;
    }> = [];
    const rootTiles = 1 << ZOOM_MIN;
    for (let x = 0; x < rootTiles; x += 1) {
      for (let y = 0; y < rootTiles; y += 1) {
        const ks = tileKeyString({ zoom: ZOOM_MIN, x, y });
        stack.push({ keyString: ks, parentKey: null, coverageRequired: false });
      }
    }

    while (stack.length > 0) {
      if (visited >= this.budget.traversal) break;
      const { keyString, parentKey, coverageRequired } = stack.pop()!;
      visited += 1;

      // Get or create the managed tile.
      let tile = this.tiles.get(keyString);
      if (!tile) {
        const key = parseTileKey(keyString);
        const bounds = tileBoundsForKey(key);
        const centerGeo: GeodeticCoord = {
          latitude: (bounds.minLat + bounds.maxLat) / 2,
          longitude: (bounds.minLon + bounds.maxLon) / 2,
          altitude: 0
        };
        tile = {
          key,
          keyString,
          bounds,
          centerGeo,
          centerECEF: geodeticToECEF(centerGeo),
          state: TileState.UNREQUESTED,
          mesh: null,
          treeBuilt: false,
          settlementState: "none",
          surfaceState: "none",
          surfaceTexture: null,
          surfaceBlend: 0,
          lastUsed: 0,
          lastVisible: 0,
          parentKey,
          childKeys: [],
          requiredChildrenMask: 0,
          readyChildrenMask: 0,
          wantsRefine: false,
          distance: Infinity,
          sse: 0
        };
        this.tiles.set(keyString, tile);
      }

      if (parentKey !== null) tile.parentKey = parentKey;
      tile.lastUsed = this.frame;

      // -- Horizon culling ------------------------------------------------
      const tileCenterNorm = Math.hypot(
        tile.centerECEF.x, tile.centerECEF.y, tile.centerECEF.z
      );
      const tcn = Math.max(1, tileCenterNorm);
      const dot =
        observerDirX * (tile.centerECEF.x / tcn) +
        observerDirY * (tile.centerECEF.y / tcn) +
        observerDirZ * (tile.centerECEF.z / tcn);

      // Conservative margin based on tile angular extent.
      const tileSpan = tileSpanMetres(tile.key.zoom);
      const tileAngularRadius = tileSpan / (2 * WGS84_A);

      if (dot < cosHorizon - tileAngularRadius * 1.2) {
        this.stats.horizonCulled += 1;
        continue;
      }

      // -- Distance -------------------------------------------------------
      const dx = observerECEF.x - tile.centerECEF.x;
      const dy = observerECEF.y - tile.centerECEF.y;
      const dz = observerECEF.z - tile.centerECEF.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);

      // Flight-corridor scoring. Every sample along the predicted trajectory
      // pulls tiles near it toward higher LOD, but samples further into the
      // future are penalised: without that, a 30 s corridor at Mach 1.5 asks for
      // maximum detail along ~50 km of ground at once and the build budget is
      // spread so thin that nothing — including the terrain directly ahead —
      // arrives in time. The penalty keeps the near corridor sharp and lets the
      // far corridor pre-load one or two levels coarser.
      let effective = distance;
      for (let i = 0; i < this.corridor.length; i += 1) {
        const point = this.corridor[i];
        const pdx = point.x - tile.centerECEF.x;
        const pdy = point.y - tile.centerECEF.y;
        const pdz = point.z - tile.centerECEF.z;
        const lead = this.corridor.length > 1 ? i / (this.corridor.length - 1) : 0;
        const scored =
          Math.sqrt(pdx * pdx + pdy * pdy + pdz * pdz) * (1 + CORRIDOR_LEAD_PENALTY * lead);
        if (scored < effective) effective = scored;
      }
      tile.distance = effective;

      // -- Frustum culling ------------------------------------------------
      const centreENU = ecefToENU(tile.centerECEF, refGeo);
      this.scratchSphere.center.set(centreENU.east, centreENU.up, centreENU.north);
      this.scratchSphere.radius = tileSpan * 0.8 + 2000;

      const insideFrustum = this.frustum.intersectsSphere(this.scratchSphere);
      const containsObserver =
        observerGeo.latitude >= tile.bounds.minLat &&
        observerGeo.latitude <= tile.bounds.maxLat &&
        observerGeo.longitude >= tile.bounds.minLon &&
        observerGeo.longitude <= tile.bounds.maxLon;
      if (!insideFrustum) {
        this.stats.frustumCulled += 1;
        // The panorama tier is deliberately prepared outside the current view.
        // Three.js still frustum-culls the meshes at draw time, but a camera turn
        // now reveals an already resident lower-quality horizon, never a hole.
        if (!containsObserver && !coverageRequired && tile.key.zoom > panoramaZoom) continue;
      }

      // Past both culling tests: this tile covers ground the camera can see,
      // and everything below (queueing, refinement) will now run for it.
      tile.lastVisible = this.frame;

      // -- SSE: screen-space error ----------------------------------------
      // Distance must be to the NEAREST point of the tile, not its centre. A
      // low-zoom tile spans thousands of km, so its centre is far away even when
      // the observer stands on it — using centre distance made huge tiles report
      // a tiny error and never refine, freezing the whole globe at zoom 2.
      const boundingRadius = tileSpan * 0.5;
      const geoError = geometricErrorForZoom(tile.key.zoom);
      const safeDist = Math.max(effective - boundingRadius, 1);
      const tanHalfFov = Math.tan(this.fovRadians / 2);
      const sse = (geoError * this.viewportHeight) / (2 * safeDist * tanHalfFov);
      tile.sse = sse;

      // -- Refinement decision with hysteresis ----------------------------
      const canRefine = tile.key.zoom < Math.min(ZOOM_MAX, maxZoomForAltitude);

      if (containsObserver && canRefine) {
        // Always resolve the real DEM column directly beneath the aircraft to
        // the altitude ceiling. It is collision-critical and becomes visible
        // immediately in a bank, orbit camera or downward look.
        tile.wantsRefine = true;
      } else if (tile.key.zoom < panoramaZoom) {
        // Guarantee a complete 360-degree base ring independently of camera aim.
        tile.wantsRefine = true;
      } else if (!insideFrustum) {
        tile.wantsRefine = false;
      } else if (canRefine) {
        if (!tile.wantsRefine && sse > SSE_SPLIT_THRESHOLD) {
          tile.wantsRefine = true;
        } else if (tile.wantsRefine && sse < SSE_MERGE_THRESHOLD) {
          tile.wantsRefine = false;
        }
      } else {
        tile.wantsRefine = false;
      }

      // -- Ensure THIS tile has geometry ----------------------------------
      // Every visited tile builds its own mesh, even one that also wants to
      // refine. A refining parent still needs a mesh to cover the ground until
      // its children are ready — otherwise, the moment a tile decides to split,
      // it stops rendering and the screen goes blank while deep (slow) tiles
      // stream in. This is exactly what froze the globe to nothing once SSE
      // started refining past zoom 2.
      if (tile.state === TileState.EVICTABLE && tile.mesh) {
        // A camera turn is not a data miss. Reactivate the resident mesh instead
        // of rebuilding and uploading an identical tile, which caused the
        // horizon to blink procedural -> blank -> detailed.
        tile.state = TileState.READY;
      } else if (
        tile.state === TileState.UNREQUESTED ||
        tile.state === TileState.FAILED ||
        (tile.state === TileState.EVICTABLE && !tile.mesh)
      ) {
        tile.state = TileState.QUEUED;
      }

      // -- Request refinement children on top of this tile's coverage ------
      if (tile.wantsRefine) {
        const nz = tile.key.zoom + 1;
        const nx = tile.key.x * 2;
        const ny = tile.key.y * 2;

        const childKeys = [
          tileKeyString({ zoom: nz, x: nx, y: ny }),
          tileKeyString({ zoom: nz, x: nx + 1, y: ny }),
          tileKeyString({ zoom: nz, x: nx, y: ny + 1 }),
          tileKeyString({ zoom: nz, x: nx + 1, y: ny + 1 })
        ];
        tile.childKeys = childKeys;

        const children = childKeys.map((childKey) => ({
          keyString: childKey,
          parentKey: keyString,
          // One parent mesh cannot be clipped to only the visible quadrants.
          // All four replacement meshes must exist before it can disappear.
          coverageRequired: insideFrustum || containsObserver
        }));
        if (insideFrustum || containsObserver) {
          // Visible detail stays at the top of the DFS work stack.
          stack.push(...children);
        } else {
          // Panorama refinement is safety coverage, not foreground work. Put it
          // behind every remaining root/visible branch so it cannot pin the
          // camera view at z12 while unused traversal budget builds the rear arc.
          stack.unshift(...children);
        }
      } else {
        tile.childKeys = [];
      }
    }

    this.stats.nodesVisited = visited;

    // Build the queue from EVERY tile that still needs geometry and was wanted
    // recently — not just the ones this frame's depth-first traversal happened
    // to reach. The traversal is budgeted (320 nodes) and dives depth-first, so
    // on any given frame it only touches a slice of the tree; rebuilding the
    // queue purely from that slice orphaned tiles that were queued on an earlier
    // frame but not re-visited, so they sat QUEUED forever and never built. That
    // starved the parent->child handoff and pinned the whole globe at zoom 2.
    const buildable: ManagedTile[] = [];
    for (const t of this.tiles.values()) {
      if (t.state === TileState.QUEUED && this.frame - t.lastUsed <= 4) {
        buildable.push(t);
      }
    }
    // Highest screen-space error first: coarse-near tiles (the foundation) build
    // before fine detail, then the column under the aircraft sharpens.
    buildable.sort((a, b) => b.sse - a.sse);
    this.queue = buildable;
  }

  // ---------------------------------------------------------------------------
  // Visibility resolution: parent -> child handoff
  // ---------------------------------------------------------------------------

  /**
   * Walk every tile and enforce the visibility invariant:
   *
   *   A parent remains VISIBLE until the children that replace its visible
   *   coverage are all READY. Then children become VISIBLE atomically and the
   *   parent transitions to RETIRING.
   */
  private resolveVisibility(): void {
    // Phase 1: compute coverage masks for tiles that want to refine.
    for (const tile of this.tiles.values()) {
      if (!tile.wantsRefine || tile.childKeys.length === 0) {
        tile.requiredChildrenMask = 0;
        tile.readyChildrenMask = 0;
        continue;
      }

      // A parent is one indivisible draw. Retiring it for only the children
      // inside the current frustum leaves rectangular holes that appear during
      // a camera turn. Every sibling is therefore required for every handoff.
      const required = 0b1111;
      let ready = 0;
      for (let i = 0; i < tile.childKeys.length; i += 1) {
        const child = this.tiles.get(tile.childKeys[i]);
        if (!child) continue;

        // A child is "ready" if the ground it owns is covered. RETIRING counts:
        // a tile only reaches that state once its *own* children were all
        // confirmed visible, so its share of the surface is still fully drawn,
        // just at a deeper level. Omitting it meant that as soon as a child
        // refined, its parent could never retire — so every ancestor stayed
        // visible and coarse geometry was drawn over the detailed terrain that
        // had replaced it.
        if (
          child.state === TileState.READY ||
          child.state === TileState.VISIBLE ||
          child.state === TileState.RETIRING
        ) {
          ready |= 1 << i;
        }
      }
      tile.requiredChildrenMask = required;
      tile.readyChildrenMask = ready;
    }

    // Phase 2: resolve visibility bottom-up (highest zoom first).
    const byZoomDesc = [...this.tiles.values()].sort(
      (a, b) => b.key.zoom - a.key.zoom
    );

    for (const tile of byZoomDesc) {
      const wanted = this.frame - tile.lastUsed <= VISIBILITY_GRACE_FRAMES;

      if (tile.wantsRefine && tile.childKeys.length > 0) {
        const allCovered =
          tile.requiredChildrenMask !== 0 &&
          (tile.readyChildrenMask & tile.requiredChildrenMask) === tile.requiredChildrenMask;

        if (allCovered) {
          // All required children ready -> make them visible, retire parent.
          for (let i = 0; i < tile.childKeys.length; i += 1) {
            if (!(tile.requiredChildrenMask & (1 << i))) continue;
            const child = this.tiles.get(tile.childKeys[i]);
            if (child && child.mesh) {
              if (child.state === TileState.READY) {
                child.state = TileState.VISIBLE;
              }
              child.mesh.visible = child.state === TileState.VISIBLE;
            }
          }
          // Hide parent.
          if (tile.mesh) tile.mesh.visible = false;
          if (tile.state === TileState.VISIBLE) tile.state = TileState.RETIRING;
        } else {
          // Not all children ready -> parent stays visible to cover the gap.
          if (
            tile.mesh &&
            (tile.state === TileState.READY ||
              tile.state === TileState.VISIBLE ||
              tile.state === TileState.RETIRING)
          ) {
            tile.state = TileState.VISIBLE;
            tile.mesh.visible = true;
          }
          // Ready children stay HIDDEN until the whole set is ready.
          //
          // Overlaying them on the parent as they arrive is what made the
          // terrain shimmer: a child tile is a refinement of the same piece of
          // ground, so the two surfaces are near-coplanar and metres apart at
          // most. Depth testing cannot separate them — at 5-20 km the buffer has
          // nowhere near that resolution — so the pair z-fight and flicker
          // between LODs every frame the camera moves. It also doubled the
          // overdraw across the whole refinement front.
          //
          // Keeping the handoff atomic is what the lifecycle was designed for:
          // the parent covers the ground alone until every required child is
          // ready, then they swap in one frame with no overlap at any point.
          for (let i = 0; i < tile.childKeys.length; i += 1) {
            const child = this.tiles.get(tile.childKeys[i]);
            if (child && child.mesh && child.state === TileState.READY) {
              child.mesh.visible = false;
            }
          }
        }
      } else if (wanted) {
        // Leaf tile: should be visible if it has geometry.
        if (
          tile.mesh &&
          (tile.state === TileState.READY ||
            tile.state === TileState.VISIBLE ||
            tile.state === TileState.RETIRING)
        ) {
          tile.state = TileState.VISIBLE;
          tile.mesh.visible = true;
        }
      } else {
        // Tile not wanted this frame.
        if (tile.mesh) tile.mesh.visible = false;
        if (
          tile.state === TileState.VISIBLE ||
          tile.state === TileState.RETIRING
        ) {
          tile.state = TileState.EVICTABLE;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Build queue
  // ---------------------------------------------------------------------------

  /** Start as many generations as the budget allows, nearest tiles first. */
  private pumpQueue(): void {
    let started = 0;
    while (
      this.queue.length > 0 &&
      started < this.budget.builds &&
      this.inFlight < this.budget.concurrentLoads
    ) {
      const tile = this.queue.shift()!;
      if (tile.state !== TileState.QUEUED) continue;
      if (this.pending.has(tile.keyString)) continue;

      tile.state = TileState.BUILDING;
      this.pending.add(tile.keyString);
      this.inFlight += 1;
      started += 1;
      void this.buildTile(tile, this.generation);
    }
  }

  private async buildTile(tile: ManagedTile, generation: number): Promise<void> {
    try {
      // The deepest DEM tile is not READY until its complete surface composite
      // is ready as well. Parent coverage therefore stays stable instead of
      // showing a procedural child and flashing again when imagery arrives.
      const needsSurface = Boolean(
        this.surfaceProvider &&
          tile.key.zoom >= SURFACE_IMAGERY_MIN_ZOOM &&
          tile.key.zoom <= this.surfaceTargetZoom &&
          this.tileWithinSurfaceRange(tile)
      );
      const surfacePromise =
        needsSurface
          ? (tile.surfaceState = "loading",
            this.surfaceProvider!.loadTexture(tile.key, tile.bounds))
          : Promise.resolve(null);
      const [data, surfaceTexture] = await Promise.all([
        this.provider.getElevationTile(tile.key),
        surfacePromise
      ]);

      if (generation !== this.generation || this.tiles.get(tile.keyString) !== tile) {
        surfaceTexture?.dispose();
        return;
      }

      const start = performance.now();
      const mesh = this.createTileMesh(data, tile);
      this.stats.buildMs = performance.now() - start;

      tile.surfaceTexture = surfaceTexture;
      tile.surfaceState = surfaceTexture
        ? "ready"
        : needsSurface
          ? "failed"
          : "none";
      const parent = tile.parentKey ? this.tiles.get(tile.parentKey) : null;
      // A refined child inherits the parent's visual blend, so changing DEM
      // LOD never restarts a rectangular procedural->satellite fade. Root tiles
      // arrive already observed; the menu/loading scene hides their fetch.
      tile.surfaceBlend = surfaceTexture
        ? parent?.surfaceTexture
          ? parent.surfaceBlend
          : 1
        : 0;
      tile.mesh = mesh;
      tile.state = TileState.READY;
      mesh.visible = false; // Visibility resolved in resolveVisibility().
      this.group.add(mesh);

      // Notify parent that a child is now ready.
      if (tile.parentKey) {
        const parent = this.tiles.get(tile.parentKey);
        if (parent) {
          const idx = parent.childKeys.indexOf(tile.keyString);
          if (idx >= 0) {
            parent.readyChildrenMask |= 1 << idx;
          }
        }
      }
    } catch {
      if (tile.surfaceState === "loading") tile.surfaceState = "failed";
      tile.state = TileState.FAILED;
    } finally {
      if (generation === this.generation) {
        this.pending.delete(tile.keyString);
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    }
  }

  /** Drain READY-but-untreed tiles only after the more important terrain queue. */
  private pumpTreeQueue(): void {
    let built = 0;
    const candidates = [...this.tiles.values()]
      .filter(
        (tile) =>
          !tile.treeBuilt &&
          tile.mesh !== null &&
          (tile.state === TileState.READY || tile.state === TileState.VISIBLE) &&
          this.forest.shouldBuild(tile.key.zoom, tile.distance)
      )
      .sort((a, b) => a.distance - b.distance);

    for (const tile of candidates) {
      if (built >= this.budget.treeBuilds) break;
      const seed = Math.imul(tile.key.zoom + 1, 73_856_093) ^
        Math.imul(tile.key.x + 1, 19_349_663) ^ Math.imul(tile.key.y + 1, 83_492_791);
      this.forest.buildForTile(
        tile.mesh!,
        seed,
        this.provider.vegetationAllowedAt?.bind(this.provider)
      );
      tile.treeBuilt = true;
      built += 1;
    }
  }

  /** Fetch GPWv4 density and build one bounded tile of roads/buildings. */
  private pumpSettlementQueue(): void {
    if (this.settlementInFlight >= 2) return;
    const candidates = [...this.tiles.values()]
      .filter((tile) =>
        tile.mesh !== null &&
        tile.settlementState === "none" &&
        (tile.state === TileState.READY || tile.state === TileState.VISIBLE) &&
        this.settlements.shouldBuild(tile.key.zoom, tile.distance)
      )
      .sort((a, b) => a.distance - b.distance);

    for (const tile of candidates) {
      if (this.settlementInFlight >= 2) break;
      tile.settlementState = "loading";
      this.settlementInFlight += 1;
      void this.population.getDensity(tile.centerGeo.latitude, tile.centerGeo.longitude)
        .then((density) => {
          if (this.tiles.get(tile.keyString) !== tile || !tile.mesh) return;
          if (density >= 25) {
            // Urban land replaces the near-field tree silhouettes on this tile;
            // Sentinel canopy colour remains underneath between city blocks.
            this.forest.removeFromTile(tile.mesh);
            const seed = Math.imul(tile.key.x + 1, 19_349_663)
              ^ Math.imul(tile.key.y + 1, 83_492_791)
              ^ Math.imul(tile.key.zoom + 1, 73_856_093);
            this.settlements.buildForTile(
              tile.mesh,
              seed,
              density,
              this.provider.vegetationAllowedAt?.bind(this.provider),
              tile.distance
            );
          }
          tile.settlementState = "ready";
        })
        .catch(() => { tile.settlementState = "failed"; })
        .finally(() => { this.settlementInFlight = Math.max(0, this.settlementInFlight - 1); });
    }
  }

  setNightFactor(night: number): void {
    this.settlements.setNightFactor(night);
  }

  /** Upgrade already-resident target LODs after DEM-derived AGL changes. */
  private pumpTargetSurfaceQueue(): void {
    if (!this.surfaceProvider) return;
    let started = 0;
    const candidates = [...this.tiles.values()]
      .filter(
        (tile) =>
          tile.mesh !== null &&
          tile.surfaceState === "none" &&
          tile.key.zoom >= SURFACE_IMAGERY_MIN_ZOOM &&
          tile.key.zoom <= this.surfaceTargetZoom &&
          this.tileWithinSurfaceRange(tile) &&
          this.frame - tile.lastVisible <= VISIBILITY_GRACE_FRAMES
      )
      .sort((a, b) => a.distance - b.distance);

    for (const tile of candidates) {
      if (
        started >= SURFACE_BACKGROUND_BUILDS ||
        this.surfaceInFlight >= SURFACE_BACKGROUND_CONCURRENT
      ) break;
      tile.surfaceState = "loading";
      this.surfaceInFlight += 1;
      started += 1;
      void this.upgradeResidentSurface(tile);
    }
  }

  private async upgradeResidentSurface(tile: ManagedTile): Promise<void> {
    try {
      const texture = await this.surfaceProvider!.loadTexture(tile.key, tile.bounds);
      if (this.tiles.get(tile.keyString) !== tile || !tile.mesh) {
        texture?.dispose();
        return;
      }
      if (texture) {
        tile.surfaceTexture?.dispose();
        tile.surfaceTexture = texture;
        tile.surfaceBlend = 0;
        tile.surfaceState = "ready";
      } else {
        tile.surfaceState = "failed";
      }
    } catch {
      tile.surfaceState = "failed";
    } finally {
      this.surfaceInFlight = Math.max(0, this.surfaceInFlight - 1);
    }
  }

  /** Distance to the nearest part of a tile, not its often-distant centre. */
  private tileWithinSurfaceRange(tile: ManagedTile): boolean {
    const nearest = Math.max(0, tile.distance - tileSpanMetres(tile.key.zoom) * 0.72);
    return nearest < this.surfaceRangeMetres;
  }

  /** Fade observed colour over stable DEM geometry instead of popping it on. */
  private advanceSurfaceBlends(): void {
    for (const tile of this.tiles.values()) {
      if (
        tile.surfaceTexture &&
        tile.state === TileState.VISIBLE &&
        tile.mesh?.visible
      ) {
        tile.surfaceBlend = Math.min(1, tile.surfaceBlend + 1 / 120);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Tile mesh creation (preserves existing ECEF->ENU architecture + skirts)
  // ---------------------------------------------------------------------------

  /**
   * Build one tile geometry on the ellipsoid with skirts.
   *
   * Vertices are stored relative to the tile own centre and the centre is
   * carried in mesh.position. Storing absolute ENU instead would put values in
   * the millions into float32 attributes and shred precision on distant tiles.
   *
   * Skirts are small vertical walls extending downward from the tile edges.
   * They hide cracks between adjacent tiles at different LOD levels without
   * requiring edge stitching.
   */
  private createTileMesh(data: TerrainTileData, tile: ManagedTile): THREE.Mesh {
    const { width, height, elevations, bounds } = data;
    const refGeo = this.origin.currentRefGeodetic;

    const centreENU = ecefToENU(tile.centerECEF, refGeo);
    const centre = new THREE.Vector3(centreENU.east, centreENU.up, centreENU.north);

    // -- Main grid vertices -----------------------------------------------
    const gridCount = width * height;

    // Skirt vertices: one ring around the entire grid edge.
    const skirtCount = 2 * width + 2 * (height - 2);
    const totalVertices = gridCount + skirtCount;

    const positions = new Float32Array(totalVertices * 3);
    const colors = new Float32Array(totalVertices * 3);
    const terrain = new Float32Array(totalVertices * 3);
    const climateAridity = new Float32Array(totalVertices);
    const hydroPixel = new Float32Array(totalVertices * 3);
    const surfaceUv = new Float32Array(totalVertices * 2);

    // Skirt depth: proportional to geometric error, clamped.
    const skirtDepth = Math.max(
      SKIRT_MIN_DEPTH,
      Math.min(SKIRT_MAX_DEPTH, geometricErrorForZoom(tile.key.zoom) * SKIRT_DEPTH_FRACTION)
    );

    // Horizontal spacing between grid samples, in metres — used to turn the
    // elevation grid into slopes for hillshade and snow-on-gentle-ground.
    const midLat = (bounds.minLat + bounds.maxLat) / 2;
    const cellX = Math.max(
      1,
      ((bounds.maxLon - bounds.minLon) * 111320 * Math.cos((midLat * Math.PI) / 180)) /
        (width - 1)
    );
    const cellZ = Math.max(1, ((bounds.maxLat - bounds.minLat) * 111320) / (height - 1));

    let index = 0;
    for (let r = 0; r < height; r += 1) {
      const v = r / (height - 1);
      const lat = bounds.maxLat - v * (bounds.maxLat - bounds.minLat);
      for (let c = 0; c < width; c += 1) {
        const u = c / (width - 1);
        const lon = bounds.minLon + u * (bounds.maxLon - bounds.minLon);
        const elev = elevations[index];

        this.scratchGeo.latitude = lat;
        this.scratchGeo.longitude = lon;
        this.scratchGeo.altitude = elev;

        const ecef = geodeticToECEF(this.scratchGeo);
        const enu = ecefToENU(ecef, refGeo);

        positions[index * 3] = enu.east - centre.x;
        positions[index * 3 + 1] = enu.up - centre.y;
        positions[index * 3 + 2] = enu.north - centre.z;

        // Classification happens per-fragment in TerrainMaterial. The vertex
        // grid only supplies the continuous DEM/climate signals. This prevents
        // beaches, treelines and other boundaries from changing at an LOD swap.
        const eW = elevations[c > 0 ? index - 1 : index];
        const eE = elevations[c < width - 1 ? index + 1 : index];
        const eN = elevations[r > 0 ? index - width : index];
        const eS = elevations[r < height - 1 ? index + width : index];
        // Use a proper one-sided derivative on tile borders. Dividing the
        // one-sided difference by 2 made every edge artificially flatter than
        // its interior and painted the quadtree as visible rectangles.
        const dzdx = (eE - eW) / ((c === 0 || c === width - 1 ? 1 : 2) * cellX);
        const dzdz = (eS - eN) / ((r === 0 || r === height - 1 ? 1 : 2) * cellZ);
        const slope = Math.hypot(dzdx, dzdz);

        // Hillshade from a NW light, ~45° up.
        const nInv = 1 / Math.hypot(dzdx, 1, dzdz);
        const ndotl = Math.max(
          0,
          -dzdx * nInv * -0.5 + 1 * nInv * 0.7 + -dzdz * nInv * -0.5
        );
        const shade = 0.6 + 0.7 * ndotl;

        // Keep this baked hillshade: it makes DEM ridges legible through haze
        // and flat midday lighting without re-sampling elevation in the shader.
        colors[index * 3] = shade;
        colors[index * 3 + 1] = shade;
        colors[index * 3 + 2] = shade;
        terrain[index * 3] = elev;
        terrain[index * 3 + 1] = slope;
        terrain[index * 3 + 2] = lat;
        climateAridity[index] = aridity(lat, lon);
        const surfacePoint = surfaceUvForLatLon(bounds, lat, lon);
        surfaceUv[index * 2] = surfacePoint.u;
        surfaceUv[index * 2 + 1] = surfacePoint.v;
        if (tile.key.zoom >= 10) {
          const pixel = mercatorGlobalPixel(lat, lon, 12);
          hydroPixel[index * 3] = pixel.gx;
          hydroPixel[index * 3 + 1] = pixel.gy;
          hydroPixel[index * 3 + 2] = 1;
        }

        index += 1;
      }
    }

    // -- Skirt vertices & colors ------------------------------------------
    let skirtIdx = gridCount;

    // Helper to copy position, skirt displacement and color from edge vertex
    const addSkirtVert = (gi: number) => {
      positions[skirtIdx * 3] = positions[gi * 3];
      positions[skirtIdx * 3 + 1] = positions[gi * 3 + 1] - skirtDepth;
      positions[skirtIdx * 3 + 2] = positions[gi * 3 + 2];

      colors[skirtIdx * 3] = colors[gi * 3] * 0.8;
      colors[skirtIdx * 3 + 1] = colors[gi * 3 + 1] * 0.8;
      colors[skirtIdx * 3 + 2] = colors[gi * 3 + 2] * 0.8;

      terrain[skirtIdx * 3] = terrain[gi * 3];
      terrain[skirtIdx * 3 + 1] = terrain[gi * 3 + 1];
      terrain[skirtIdx * 3 + 2] = terrain[gi * 3 + 2];
      climateAridity[skirtIdx] = climateAridity[gi];
      hydroPixel[skirtIdx * 3] = hydroPixel[gi * 3];
      hydroPixel[skirtIdx * 3 + 1] = hydroPixel[gi * 3 + 1];
      hydroPixel[skirtIdx * 3 + 2] = hydroPixel[gi * 3 + 2];
      surfaceUv[skirtIdx * 2] = surfaceUv[gi * 2];
      surfaceUv[skirtIdx * 2 + 1] = surfaceUv[gi * 2 + 1];

      skirtIdx += 1;
    };

    // Top edge (r=0)
    for (let c = 0; c < width; c += 1) addSkirtVert(c);
    // Bottom edge (r=height-1)
    for (let c = 0; c < width; c += 1) addSkirtVert((height - 1) * width + c);
    // Left edge (c=0, excluding corners)
    for (let r = 1; r < height - 1; r += 1) addSkirtVert(r * width);
    // Right edge (c=width-1, excluding corners)
    for (let r = 1; r < height - 1; r += 1) addSkirtVert(r * width + width - 1);

    // -- Indices: main grid -----------------------------------------------
    // Winding must be CCW seen from above. Rows run north->south (lat descends
    // with r) while columns run west->east, so the row axis is -Z in render
    // space and the naive (a, d, b) order comes out clockwise: every triangle
    // faced *into* the planet. With the default FrontSide material that
    // backface-culled the entire globe — the terrain was built, placed and
    // marked visible, but drew nothing and swallowed downward raycasts. The
    // skirt loops below already wind outward correctly; only the grid was flipped.
    const indices: number[] = [];
    for (let r = 0; r < height - 1; r += 1) {
      for (let c = 0; c < width - 1; c += 1) {
        const a = r * width + c;
        const b = a + 1;
        const d = a + width;
        const e = d + 1;
        indices.push(a, b, d, b, e, d);
      }
    }

    // -- Indices: skirts --------------------------------------------------
    const topSkirtStart = gridCount;
    for (let c = 0; c < width - 1; c += 1) {
      const gridA = c;
      const gridB = c + 1;
      const skirtA = topSkirtStart + c;
      const skirtB = topSkirtStart + c + 1;
      indices.push(gridA, skirtA, gridB, gridB, skirtA, skirtB);
    }

    const bottomSkirtStart = topSkirtStart + width;
    for (let c = 0; c < width - 1; c += 1) {
      const gridA = (height - 1) * width + c;
      const gridB = gridA + 1;
      const skirtA = bottomSkirtStart + c;
      const skirtB = bottomSkirtStart + c + 1;
      indices.push(gridA, gridB, skirtA, skirtA, gridB, skirtB);
    }

    // The left and right runs of the skirt ring hold only the *interior* rows
    // (1 .. height-2); the two corner rows of those edges are already covered by
    // the first and last vertex of the top and bottom runs. Walking r over
    // `height - 2` quads and reading `start + r + 1` therefore stepped one vertex
    // past the end of the run on the final iteration, emitting an index equal to
    // totalVertices.
    //
    // That single out-of-range index is why the globe was invisible. WebGL
    // rejects an entire drawElements call when any index falls outside the bound
    // attributes, so every tile was silently dropped by the driver — the meshes
    // were built, placed, lit and marked visible, three.js counted the draw call,
    // and not one fragment was ever produced. Nothing about the material, the
    // frustum or the scene graph could show it.
    //
    // Mapping the corner rows onto the top/bottom skirt vertices keeps every
    // index in range and closes the corner cracks the old loops left behind.
    const leftSkirtStart = bottomSkirtStart + width;
    const rightSkirtStart = leftSkirtStart + (height - 2);
    const leftSkirtVert = (r: number): number =>
      r === 0
        ? topSkirtStart
        : r === height - 1
          ? bottomSkirtStart
          : leftSkirtStart + (r - 1);
    const rightSkirtVert = (r: number): number =>
      r === 0
        ? topSkirtStart + width - 1
        : r === height - 1
          ? bottomSkirtStart + width - 1
          : rightSkirtStart + (r - 1);

    for (let r = 0; r < height - 1; r += 1) {
      const gridA = r * width;
      const gridB = (r + 1) * width;
      const skirtA = leftSkirtVert(r);
      const skirtB = leftSkirtVert(r + 1);
      indices.push(gridA, gridB, skirtA, skirtA, gridB, skirtB);
    }

    for (let r = 0; r < height - 1; r += 1) {
      const gridA = r * width + width - 1;
      const gridB = (r + 1) * width + width - 1;
      const skirtA = rightSkirtVert(r);
      const skirtB = rightSkirtVert(r + 1);
      indices.push(gridA, skirtA, gridB, gridB, skirtA, skirtB);
    }

    // -- Normals calculation (on main grid first to prevent skirt distortion) --
    const gridGeometry = new THREE.BufferGeometry();
    gridGeometry.setAttribute("position", new THREE.BufferAttribute(positions.subarray(0, gridCount * 3), 3));
    gridGeometry.setIndex(indices.slice(0, (height - 1) * (width - 1) * 6));
    gridGeometry.computeVertexNormals();

    const gridNormals = (gridGeometry.getAttribute("normal") as THREE.BufferAttribute).array;
    const normals = new Float32Array(totalVertices * 3);
    normals.set(gridNormals);

    // Copy edge normals to skirt vertices
    let sNormIdx = gridCount;
    const copyNorm = (gi: number) => {
      normals[sNormIdx * 3] = gridNormals[gi * 3];
      normals[sNormIdx * 3 + 1] = gridNormals[gi * 3 + 1];
      normals[sNormIdx * 3 + 2] = gridNormals[gi * 3 + 2];
      sNormIdx += 1;
    };
    for (let c = 0; c < width; c += 1) copyNorm(c);
    for (let c = 0; c < width; c += 1) copyNorm((height - 1) * width + c);
    for (let r = 1; r < height - 1; r += 1) copyNorm(r * width);
    for (let r = 1; r < height - 1; r += 1) copyNorm(r * width + width - 1);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aTerrain", new THREE.BufferAttribute(terrain, 3));
    geometry.setAttribute("aAridity", new THREE.BufferAttribute(climateAridity, 1));
    geometry.setAttribute("aHydroPixel", new THREE.BufferAttribute(hydroPixel, 3));
    geometry.setAttribute("aSurfaceUv", new THREE.BufferAttribute(surfaceUv, 2));
    geometry.userData.terrainGrid = { width, height, bounds };
    geometry.setIndex(indices);
    geometry.computeBoundingSphere();

    // Renderer uniform uploads are cached per material, not per mesh. Imagery
    // tiles therefore need independent uniform state; all materials still share
    // the same customProgramCacheKey, so Three reuses one compiled GPU program.
    const meshMaterial = this.surfaceProvider
      ? createTerrainMaterial(this.hydrologyTexture)
      : this.material;
    const mesh = new THREE.Mesh(geometry, meshMaterial);
    mesh.position.copy(centre);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.name = `globe-${tile.keyString}`;
    mesh.onBeforeRender = () =>
      bindTerrainSurfaceTexture(
        meshMaterial,
        tile.surfaceTexture,
        tile.surfaceBlend * this.surfaceInfluence
      );
    return mesh;
  }

  // ---------------------------------------------------------------------------
  // Eviction
  // ---------------------------------------------------------------------------

  /** Drop tiles nobody wants, oldest first, once over the resident ceiling. */
  private evictStale(): void {
    if (this.tiles.size <= this.budget.residentTiles) return;

    const candidates: ManagedTile[] = [];
    for (const tile of this.tiles.values()) {
      if (
        tile.lastUsed < this.frame &&
        (tile.state === TileState.EVICTABLE ||
          tile.state === TileState.RETIRING ||
          tile.state === TileState.FAILED)
      ) {
        candidates.push(tile);
      }
    }

    candidates.sort((a, b) => a.lastUsed - b.lastUsed);

    let toRemove = this.tiles.size - this.budget.residentTiles;
    for (const tile of candidates) {
      if (toRemove <= 0) break;
      if (tile.mesh) {
        this.forest.removeFromTile(tile.mesh);
        this.settlements.removeFromTile(tile.mesh);
        this.group.remove(tile.mesh);
        tile.mesh.geometry.dispose();
        if (tile.mesh.material !== this.material) {
          (tile.mesh.material as THREE.Material).dispose();
        }
      }
      tile.surfaceTexture?.dispose();
      this.tiles.delete(tile.keyString);
      this.stats.evictions += 1;
      toRemove -= 1;
    }
  }

  // ---------------------------------------------------------------------------
  // Utility
  // ---------------------------------------------------------------------------

  /**
   * Shift resident tiles when the render origin moves.
   *
   * Only mesh.position moves -- the vertex buffers are tile-relative, so a
   * rebase is a handful of vector subtractions rather than a rebuild.
   */
  rebase(oldOriginECEF: ECEFCoord, newOriginECEF: ECEFCoord): void {
    this.stats.rebases += 1;
    const rotation = renderFrameRotation(oldOriginECEF, newOriginECEF);
    for (const tile of this.tiles.values()) {
      if (!tile.mesh) continue;
      this.origin.ecefToRenderLocal(tile.centerECEF, tile.mesh.position);
      tile.mesh.quaternion.premultiply(rotation).normalize();
    }
  }

  /** Drop everything -- used when teleporting so old geography cannot linger. */
  clear(): void {
    for (const tile of this.tiles.values()) {
      if (tile.mesh) {
        this.forest.removeFromTile(tile.mesh);
        this.settlements.removeFromTile(tile.mesh);
        this.group.remove(tile.mesh);
        tile.mesh.geometry.dispose();
        if (tile.mesh.material !== this.material) {
          (tile.mesh.material as THREE.Material).dispose();
        }
      }
      tile.surfaceTexture?.dispose();
    }
    this.tiles.clear();
    this.generation += 1;
    this.pending.clear();
    this.queue = [];
    this.inFlight = 0;
    this.settlementInFlight = 0;
  }

  dispose(): void {
    this.clear();
    this.forest.dispose();
    this.settlements.dispose();
    this.surfaceProvider?.dispose();
    this.material.dispose();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════════

function tileKeyString(key: TileKey): string {
  return `${key.zoom}/${key.x}/${key.y}`;
}

function parseTileKey(keyString: string): TileKey {
  const parts = keyString.split("/");
  return {
    zoom: parseInt(parts[0], 10),
    x: parseInt(parts[1], 10),
    y: parseInt(parts[2], 10)
  };
}

function tileBoundsForKey(key: TileKey): TileBounds {
  const tiles = Math.pow(2, key.zoom);
  const lonStep = 360 / tiles;
  const latStep = 180 / tiles;
  const minLon = -180 + key.x * lonStep;
  const maxLat = 90 - key.y * latStep;
  return { minLon, maxLon: minLon + lonStep, minLat: maxLat - latStep, maxLat };
}

function tileSpanMetres(zoom: number): number {
  return (WGS84_A * Math.PI * 2) / Math.pow(2, zoom);
}
