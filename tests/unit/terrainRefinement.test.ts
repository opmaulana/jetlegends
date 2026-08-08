import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  GlobeQuadtree,
  DEFAULT_BUDGET,
  surfaceInfluenceForAltitude,
  panoramaZoomForAltitude,
  zoomCeilingForAltitude
} from "../../src/world/GlobeQuadtree";
import type { EarthTileProvider, TileKey, TerrainTileData } from "../../src/world/EarthTileProvider";
import { FloatingOrigin } from "../../src/game/FloatingOrigin";
import { RealSurfaceProvider } from "../../src/world/RealSurfaceProvider";

/** Mountainous DEM, so refinement has real relief to resolve. */
class ReliefProvider implements EarthTileProvider {
  readonly name = "Relief";
  /** Simulated per-tile fetch latency, milliseconds. 0 = instant (cache hit). */
  constructor(private readonly latencyMs = 0) {}
  getHeightAt(): number {
    return 0;
  }
  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    }
    const width = 17;
    const height = 17;
    const elevations = new Float32Array(width * height);
    for (let i = 0; i < elevations.length; i += 1) elevations[i] = 3000 + (i % 7) * 220;
    const tiles = Math.pow(2, key.zoom);
    const lonStep = 360 / tiles;
    const latStep = 180 / tiles;
    const minLon = -180 + key.x * lonStep;
    const maxLat = 90 - key.y * latStep;
    return {
      key,
      width,
      height,
      elevations,
      bounds: { minLon, maxLon: minLon + lonStep, minLat: maxLat - latStep, maxLat }
    };
  }
}

class GatedSurfaceProvider extends RealSurfaceProvider {
  readonly requestedZooms: number[] = [];
  private releaseGate: (() => void) | null = null;
  private readonly gate = new Promise<void>((resolve) => {
    this.releaseGate = resolve;
  });

  constructor() {
    super({ network: false, tileCache: null });
  }

  override async loadTexture(key: TileKey): Promise<THREE.CanvasTexture | null> {
    this.requestedZooms.push(key.zoom);
    await this.gate;
    return new THREE.CanvasTexture({ width: 1, height: 1 } as HTMLCanvasElement);
  }

  release(): void {
    this.releaseGate?.();
  }
}

/** A camera at the render origin looking north, the way the game flies. */
function lookingNorth(): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(70, 1.78, 2, 30000);
  camera.position.set(0, 0, 0);
  camera.lookAt(0, 0, 1);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

/** Deepest zoom actually being drawn, and how many meshes are visible. */
function visibleState(quadtree: GlobeQuadtree) {
  let deepest = -1;
  let visible = 0;
  for (const child of quadtree.group.children) {
    const mesh = child as THREE.Mesh;
    if (!mesh.visible) continue;
    visible += 1;
    const zoom = Number(String(mesh.name).replace("globe-", "").split("/")[0]);
    if (zoom > deepest) deepest = zoom;
  }
  return { deepest, visible };
}

/** Fly `frames` frames over Everest, letting async tile builds settle. */
async function settleOverEverest(frames: number, latencyMs = 0) {
  const origin = new FloatingOrigin({ latitude: 27.99, longitude: 86.93, altitude: 8200 });
  const quadtree = new GlobeQuadtree(new ReliefProvider(latencyMs), origin, DEFAULT_BUDGET);
  quadtree.setCamera(lookingNorth());
  const observer = origin.currentObserverECEF;

  for (let frame = 0; frame < frames; frame += 1) {
    quadtree.update(observer, observer);
    // Let the build promises for this frame resolve before the next traversal.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return quadtree;
}

describe("terrain refinement", () => {
  it("unlocks progressively deeper real DEM geometry during descent", () => {
    expect(zoomCeilingForAltitude(50_000)).toBe(8);
    expect(zoomCeilingForAltitude(20_000)).toBe(10);
    expect(zoomCeilingForAltitude(10_000)).toBe(12);
    expect(zoomCeilingForAltitude(3_000)).toBe(13);
    expect(zoomCeilingForAltitude(500)).toBe(14);
  });

  it("hands ground-level detail back to procedural materials", () => {
    expect(surfaceInfluenceForAltitude(100)).toBeCloseTo(0.28);
    expect(surfaceInfluenceForAltitude(800)).toBeGreaterThan(0);
    expect(surfaceInfluenceForAltitude(800)).toBeLessThan(0.5);
    expect(surfaceInfluenceForAltitude(3_000)).toBeGreaterThan(0.29);
    expect(surfaceInfluenceForAltitude(8_000)).toBeGreaterThan(0.58);
    expect(surfaceInfluenceForAltitude(20_000)).toBeGreaterThan(0.9);
    expect(surfaceInfluenceForAltitude(50_000)).toBe(1);
  });

  it("keeps a bounded coarse panorama available at every altitude", () => {
    expect(panoramaZoomForAltitude(500)).toBe(5);
    expect(panoramaZoomForAltitude(10_000)).toBe(5);
    expect(panoramaZoomForAltitude(30_000)).toBe(4);
    expect(panoramaZoomForAltitude(150_000)).toBe(3);
  });

  it("keeps the parent stable until deepest-LOD imagery is ready", async () => {
    const origin = new FloatingOrigin({ latitude: 36.1069, longitude: -112.1129, altitude: 500 });
    const surface = new GatedSurfaceProvider();
    const quadtree = new GlobeQuadtree(
      new ReliefProvider(),
      origin,
      DEFAULT_BUDGET,
      "high",
      undefined,
      surface
    );
    quadtree.setCamera(lookingNorth());
    const observer = origin.currentObserverECEF;

    for (let frame = 0; frame < 160; frame += 1) {
      quadtree.update(observer, observer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(surface.requestedZooms.length).toBeGreaterThan(0);
    // Imagery must exist on the stable parent chain as well as the deepest
    // terrain LOD. Restricting requests to z14 makes each child appear as a
    // rectangular satellite patch over procedural parents while it streams.
    expect(Math.max(...surface.requestedZooms)).toBeLessThan(14);
    expect(surface.requestedZooms.some((zoom) => zoom < 14)).toBe(true);
    expect(visibleState(quadtree).deepest).toBeLessThan(14);

    surface.release();
    for (let frame = 0; frame < 160; frame += 1) {
      quadtree.update(observer, observer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(surface.requestedZooms).toContain(14);
    expect(visibleState(quadtree).deepest).toBe(14);
    const internalTiles = (quadtree as unknown as {
      tiles: Map<string, { key: TileKey; state: number; surfaceBlend: number }>;
    }).tiles;
    const visibleDeepTiles = [...internalTiles.values()].filter(
      (tile) => tile.key.zoom === 14 && tile.state === 4
    );
    expect(visibleDeepTiles.length).toBeGreaterThan(0);
    expect(visibleDeepTiles.every((tile) => tile.surfaceBlend > 0)).toBe(true);
    expect(visibleDeepTiles.every((tile) => tile.surfaceBlend <= 1)).toBe(true);
    quadtree.dispose();
  });

  /**
   * The thing the player actually sees. The parent/child handoff is atomic —
   * a parent covers the ground alone until every required child is ready, then
   * they swap in one frame — which is what stops coarse and fine geometry
   * z-fighting. The risk that buys is starvation: if the handoff can never
   * complete, the globe sits at a coarse zoom forever and mountains render as
   * smooth blobs with none of the DEM's detail.
   */
  it("refines to high zoom instead of sitting on coarse tiles", async () => {
    const quadtree = await settleOverEverest(150);
    const { deepest, visible } = visibleState(quadtree);
    console.log("REFINEMENT (no latency):", { deepest, visible });

    expect(visible).toBeGreaterThan(0);
    // At 8.2 km the altitude ceiling allows zoom 12; anything below ~10 means
    // the handoff is starving and the DEM's relief is being thrown away.
    expect(deepest).toBeGreaterThanOrEqual(10);
    quadtree.dispose();
  });

  /**
   * The realistic case. Real DEM tiles come off a CDN, so every build waits on
   * the network — and an atomic handoff cannot complete until the *slowest* of
   * four siblings lands. This is the condition the ideal-latency test cannot
   * see, and it is what the player experiences after a teleport.
   */
  it("still refines when tile fetches take real network time", async () => {
    const quadtree = await settleOverEverest(150, 40);
    const { deepest, visible } = visibleState(quadtree);
    console.log("REFINEMENT (40ms latency):", { deepest, visible });

    expect(visible).toBeGreaterThan(0);
    expect(deepest).toBeGreaterThanOrEqual(10);
    quadtree.dispose();
  });

  /**
   * Refinement must also be *stable*. The traversal is budgeted, so on any given
   * frame it only reaches part of the tree; detail that has already been earned
   * must not collapse back to the parent just because this frame's traversal
   * went somewhere else.
   */
  it("holds its refinement level once reached", async () => {
    const origin = new FloatingOrigin({ latitude: 27.99, longitude: 86.93, altitude: 8200 });
    const quadtree = new GlobeQuadtree(new ReliefProvider(), origin, DEFAULT_BUDGET);
    quadtree.setCamera(lookingNorth());
    const observer = origin.currentObserverECEF;

    for (let frame = 0; frame < 150; frame += 1) {
      quadtree.update(observer, observer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const settled = visibleState(quadtree).deepest;

    let worst = settled;
    for (let frame = 0; frame < 60; frame += 1) {
      quadtree.update(observer, observer);
      await new Promise((resolve) => setTimeout(resolve, 0));
      worst = Math.min(worst, visibleState(quadtree).deepest);
    }
    // No frame may drop more than one level below the settled depth.
    expect(worst).toBeGreaterThanOrEqual(settled - 1);
    quadtree.dispose();
  });
});
