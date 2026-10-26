import * as THREE from "three";
import type { QualityPreset } from "../game/store";
import { OceanSystem } from "./OceanSystem";
import { AirportInstance } from "./AirportInstance";
import { BiomeSystem } from "./biome/BiomeSystem";
import { ChunkManager } from "./biome/ChunkManager";
import { PointsOfInterest } from "./biome/PointsOfInterest";
import { GlobeQuadtree } from "./GlobeQuadtree";
import { ProceduralEarthProvider, type GeodeticAirfield } from "./EarthTileProvider";
import { RealElevationProvider } from "./RealElevationProvider";
import { FlattenedElevationProvider } from "./FlattenedElevationProvider";
import type { FloatingOrigin } from "../game/FloatingOrigin";
import { FOREST_RENDER_LAYER } from "./ForestSystem";
import { HydrologySystem } from "./HydrologySystem";
import { ecefToGeodetic } from "./GeoCoordinates";
import { TileCache } from "./TileCache";
import { RealSurfaceProvider } from "./RealSurfaceProvider";

/**
 * The procedural world: an endless biome-driven landscape that streams terrain
 * chunks around the player, plus the ocean and the airports/landmarks scattered
 * through it.
 *
 * Sky, light, fog and weather deliberately live *outside* this class — see
 * `Atmosphere` and `WeatherDirector`. Keeping "the ground" and "the air"
 * separate is what let the day/night cycle stop fighting the sky shader.
 */
export class World {
  readonly group = new THREE.Group();
  /** Safe geographic overlays remain visible when Cesium owns the land globe. */
  readonly overlayGroup = new THREE.Group();

  /** Airports discovered or placed in the streamed world. */
  airports: AirportInstance[] = [];
  /** The airport the player starts at, at the world origin. */
  homeAirport: AirportInstance | null = null;

  private readonly scene: THREE.Scene;
  private quality: QualityPreset;
  private readonly ocean: OceanSystem;
  private biomeSys: BiomeSystem | null = null;
  private chunkManager: ChunkManager | null = null;
  private pois: PointsOfInterest | null = null;
  private globeQuadtree: GlobeQuadtree | null = null;
  private origin: FloatingOrigin | null = null;
  /** Predicted flight path, soonest first, for corridor streaming. */
  private corridorECEF: Array<{ x: number; y: number; z: number }> = [];
  private seed = 42_007;
  private earthProvider: FlattenedElevationProvider | null = null;
  private realProvider: RealElevationProvider | null = null;
  private hydrology: HydrologySystem | null = null;
  private readonly scratchSea = new THREE.Vector3();
  private renderBlend = 1;

  constructor(scene: THREE.Scene, quality: QualityPreset = "high", origin?: FloatingOrigin) {
    this.scene = scene;
    this.quality = quality;
    this.ocean = new OceanSystem(quality);

    if (origin) {
      this.origin = origin;
      // Real DEM (AWS Terrarium) with procedural fallback, then airfield
      // flattening on top. If the network/DEM is unavailable the fallback keeps
      // the world whole; flattening keeps runways landable on either.
      const procedural = new ProceduralEarthProvider(this.seed);
      const tileCache = new TileCache();
      const real = new RealElevationProvider({ fallbackProvider: procedural, tileCache });
      const surfaceProvider =
        import.meta.env.VITE_DISABLE_REAL_SURFACE === "true"
          ? null
          : new RealSurfaceProvider({
              tileCache,
              urlTemplate: import.meta.env.VITE_REAL_SURFACE_URL || undefined
            });
      const provider = new FlattenedElevationProvider(real);
      this.realProvider = real;
      this.earthProvider = provider;
      this.hydrology = new HydrologySystem(real, origin, this.ocean.normalTexture);
      this.globeQuadtree = new GlobeQuadtree(
        provider,
        origin,
        undefined,
        quality,
        this.hydrology.field.texture,
        surfaceProvider
      );
      origin.onRebase((_delta, oldOrigin, newOrigin) => {
        this.globeQuadtree?.rebase(oldOrigin, newOrigin);
        this.hydrology?.onRebase(oldOrigin, newOrigin);
      });
    }
  }

  /** Terrain elevation directly below a geodetic point, metres MSL. */
  groundElevationAt(latitude: number, longitude: number): number {
    return this.earthProvider ? this.earthProvider.getHeightAt(latitude, longitude) : 0;
  }

  /** Natural terrain elevation before airfield flattening, metres MSL. */
  rawGroundElevationAt(latitude: number, longitude: number): number {
    return this.earthProvider ? this.earthProvider.rawHeightAt(latitude, longitude) : 0;
  }

  /**
   * Register the airfield footprints the globe should flatten toward, in
   * geodetic space. This is what keeps the visible runway tile and the
   * collision surface at the same height.
   */
  setAirfields(fields: GeodeticAirfield[]): void {
    this.earthProvider?.setAirfields(fields);
  }

  /** Tell the terrain where the aircraft is heading, for predictive streaming. */
  setPrefetchPoint(ecef: { x: number; y: number; z: number }): void {
    this.corridorECEF = [ecef];
  }

  /**
   * Tell the terrain the whole predicted flight path, soonest first. High-res
   * DEM streams along this corridor instead of only around a single point
   * ahead, which is what keeps a Mach 1.5 run at a mountain range from
   * outrunning its own terrain.
   */
  setFlightCorridor(points: Array<{ x: number; y: number; z: number }>): void {
    this.corridorECEF = points;
    if (points.length > 0) {
      const ahead = ecefToGeodetic(points[points.length - 1]);
      this.hydrology?.requestAround(ahead.latitude, ahead.longitude);
    }
  }

  /**
   * Warm the terrain caches. The global base pyramid runs in the background so
   * the game can start immediately; the region around the spawn point is warmed
   * to full detail first, since that is the ground the player actually touches.
   *
   * Safe to call again after a teleport with the new coordinates.
   */
  async warmTerrain(
    latitude: number,
    longitude: number,
    onProgress?: (progress: { completed: number; total: number }) => void
  ): Promise<void> {
    const provider = this.realProvider;
    if (!provider) return;
    await provider.prewarmRegion(latitude, longitude, 60_000, 12);
    this.hydrology?.requestAround(latitude, longitude);
    void provider.prewarmGlobalBase(5, onProgress);
  }

  /** Live terrain statistics for the debug overlay. */
  get terrainStats() {
    return this.globeQuadtree?.statistics ?? null;
  }

  get terrainProviderName(): string {
    if (!this.globeQuadtree) return "none";
    // Be honest: only claim real DEM once a real tile has actually decoded.
    if (this.realProvider && !this.realProvider.hasRealData) {
      return "Procedural-WGS84 (DEM fallback)";
    }
    return this.globeQuadtree.providerName;
  }

  get planetaryTelemetry() {
    return {
      hydrology: this.hydrology?.telemetry ?? null,
      ocean: this.ocean.telemetry
    };
  }

  /** Drop all streamed terrain — used when teleporting across the planet. */
  resetTerrain(): void {
    this.globeQuadtree?.clear();
    this.hydrology?.reset();
  }

  /** Apply runtime quality changes to world-owned rendering stages. */
  applyPreset(quality: QualityPreset): void {
    this.quality = quality;
    this.globeQuadtree?.applyPreset(quality);
    this.ocean.applyPreset(quality);
  }

  /**
   * Fade the near-field procedural ground/ecology over the Cesium canvas.
   * Materials remember their original render state so leaving the transition
   * band restores opaque depth writes instead of permanently turning the globe
   * into a costly transparent mesh soup.
   */
  /**
   * Ground the cloud field must stop at. Empty while Cesium owns the globe:
   * `setRenderBlend(0)` hides this tree, and the clouds cannot see Cesium depth.
   */
  get cloudOccluders(): readonly THREE.Object3D[] {
    return this.group.visible ? [this.group] : [];
  }

  setRenderBlend(opacity: number): void {
    const blend = THREE.MathUtils.clamp(opacity, 0, 1);
    if (Math.abs(blend - this.renderBlend) < 0.005) return;
    this.renderBlend = blend;
    this.group.visible = blend > 0.002;
    if (!this.group.visible) return;

    const materials = new Set<THREE.Material>();
    this.group.traverse((object) => {
      const renderable = object as THREE.Object3D & {
        material?: THREE.Material | THREE.Material[];
      };
      const owned = renderable.material;
      if (Array.isArray(owned)) owned.forEach((material) => materials.add(material));
      else if (owned) materials.add(owned);
    });

    for (const material of materials) {
      const wasTransparent = material.transparent;
      const wroteDepth = material.depthWrite;
      const state = material.userData.jlWorldBlendState as
        | {
            opacity: number;
            transparent: boolean;
            depthWrite: boolean;
          }
        | undefined;
      const original = state ?? {
        opacity: material.opacity,
        transparent: material.transparent,
        depthWrite: material.depthWrite
      };
      if (!state) material.userData.jlWorldBlendState = original;

      if (blend >= 0.998) {
        material.opacity = original.opacity;
        material.transparent = original.transparent;
        material.depthWrite = original.depthWrite;
      } else {
        material.opacity = original.opacity * blend;
        material.transparent = true;
        material.depthWrite = false;
      }
      // Opacity is a uniform; recompilation is needed only when the render-path
      // flags change at the edges of the band, not on every flight frame.
      if (material.transparent !== wasTransparent || material.depthWrite !== wroteDepth) {
        material.needsUpdate = true;
      }
    }
  }

  /** Public accessor for the biome system (used by physics and UI). */
  get biome(): BiomeSystem | null {
    return this.biomeSys;
  }

  /** Seed the procedural generators. Call before `build()`. */
  setSeed(seed: number): void {
    this.seed = seed;
    this.biomeSys = new BiomeSystem(seed);
    this.pois = new PointsOfInterest(this.biomeSys, seed);
    // The shared height function reads the active biome context from here.
    (window as unknown as Record<string, unknown>).__JL_WORLD_CTX__ = {
      biomeSys: this.biomeSys,
      seed
    };
  }

  build(): THREE.Group {
    if (!this.biomeSys) this.setSeed(this.seed);
    this.overlayGroup.add(this.ocean.mesh);

    if (this.globeQuadtree) {
      this.group.add(this.globeQuadtree.group);
    }
    if (this.hydrology) this.group.add(this.hydrology.group);

    // NOTE: `build()` runs before the world group is added to the scene, so
    // `this.group.parent` is still null here — the chunk manager gets the scene
    // handed to us in the constructor instead.
    // ChunkManager is deliberately NOT constructed any more. It owned an
    // endless flat XZ world, which is exactly the architecture being replaced.
    // Its useful parts (noise, biome colouring, terrain material) now serve the
    // globe: `TerrainMaterial` shades globe tiles and `heightField` supplies
    // elevation to `ProceduralEarthProvider`. Nothing renders a flat plane.

    this.homeAirport = new AirportInstance("home_airport", new THREE.Vector3(0, 0, 0));
    this.airports.push(this.homeAirport);

    this.pois!.ensureRegion(0, 0);
    for (const poi of this.pois!.getAll()) {
      if (poi.type !== "airport") continue;
      this.airports.push(
        new AirportInstance(
          `poi_airport_${poi.position.x.toFixed(0)}_${poi.position.z.toFixed(0)}`,
          poi.position
        )
      );
    }

    return this.group;
  }

  update(
    dt: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    sunDirection: THREE.Vector3,
    horizonColour?: THREE.Color,
    dayFactor = 1,
    camera?: THREE.Camera
  ): void {
    // Data authorities keep following the observer even when Cesium owns every
    // visible pixel. This is physics/cache work, not an invisible render pass.
    const observerGeo = this.origin?.renderLocalToGeodetic(playerPos);
    if (observerGeo) {
      this.ocean.setObservationLocation(observerGeo.latitude, observerGeo.longitude);
      this.ocean.setViewAltitude(observerGeo.altitude);
    }
    // Cesium owns the visible globe in the normal game and `setRenderBlend(0)`
    // hides this entire render tree. Continuing to animate its ocean, traverse
    // a second terrain quadtree and update invisible hydrology every rAF spent
    // CPU on a world that could not contribute a pixel. Height providers and
    // runway collision remain available independently of these visual updates.
    this.ocean.update(elapsed, sunDirection, horizonColour, dayFactor);
    // Keep the ocean centred under the player so the finite water plane always
    // reaches the horizon in an endless world.
    this.ocean.mesh.position.x = playerPos.x;
    this.ocean.mesh.position.z = playerPos.z;
    // Pin the water plane to geodetic sea level (MSL 0) under the player, not to
    // render-local Y=0. Render-local Y=0 is the floating-origin reference
    // altitude — which after any climb or teleport is thousands of metres up, so
    // a Y=0 ocean would sit at eye level and drown the terrain. This is the
    // tangent-plane approximation of sea level, exact under the aircraft.
    if (this.origin) {
      const geo = observerGeo ?? this.origin.renderLocalToGeodetic(playerPos);
      const sea = this.origin.geodeticToRenderLocal(
        { latitude: geo.latitude, longitude: geo.longitude, altitude: 0 },
        this.scratchSea
      );
      this.ocean.mesh.position.y = sea.y;
      if (!this.group.visible) return;
      this.hydrology?.update(geo.latitude, geo.longitude, dt * 1000, elapsed);
    }

    if (!this.group.visible) return;
    void dt;

    this.pois?.ensureRegion(playerPos.x, playerPos.z);

    // The globe owns the visible world now. It is driven from the observer's
    // authoritative ECEF position plus a prefetch point ahead of the aircraft,
    // and every stage of its work is budgeted per frame.
    if (this.globeQuadtree && this.origin) {
      // Provide camera for SSE and frustum culling before the traversal.
      if (camera && (camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
        camera.layers.enable(FOREST_RENDER_LAYER);
        this.globeQuadtree.setCamera(camera as THREE.PerspectiveCamera);
      }
      const observer = this.origin.currentObserverECEF;
      this.globeQuadtree.update(
        observer,
        this.corridorECEF.length > 0 ? this.corridorECEF : observer
      );
      this.globeQuadtree.setNightFactor(
        1 - THREE.MathUtils.smoothstep(sunDirection.y, -0.15, 0.22)
      );
    }
  }

  /**
   * Build the terrain ring around a point immediately, ignoring the per-frame
   * budget. Used once at load so the player doesn't drop into an empty world
   * while chunks trickle in.
   */
  primeAround(x: number, z: number): void {
    // 9x9 ring — enough to fill the view before the first frame is shown.
    this.chunkManager?.update(x, z, 200);
  }

  /** Find the nearest airport to a position. */
  nearestAirport(position: THREE.Vector3): AirportInstance | null {
    let best: AirportInstance | null = null;
    let bestDist = Infinity;
    for (const airport of this.airports) {
      const distance = airport.distanceToMain(position);
      if (distance < bestDist) {
        bestDist = distance;
        best = airport;
      }
    }
    return best;
  }

  /** Get points of interest near a position. */
  getPoisNear(position: THREE.Vector3, radius: number) {
    return this.pois?.near(position, radius) ?? [];
  }

  dispose(): void {
    this.ocean.dispose();
    this.overlayGroup.clear();
    this.chunkManager?.dispose();
    this.globeQuadtree?.dispose();
    this.hydrology?.dispose();
  }
}
