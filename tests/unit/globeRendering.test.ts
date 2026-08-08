import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { GlobeQuadtree, DEFAULT_BUDGET } from "../../src/world/GlobeQuadtree";
import { EarthTileProvider, TileKey, TerrainTileData } from "../../src/world/EarthTileProvider";
import { FloatingOrigin } from "../../src/game/FloatingOrigin";
import { geodeticToECEF, ecefToENU, GeodeticCoord } from "../../src/world/GeoCoordinates";

class MockTileProvider implements EarthTileProvider {
  readonly name = "MockProvider";

  getHeightAt(): number {
    return 0;
  }

  async getElevationTile(key: TileKey): Promise<TerrainTileData> {
    const width = 9;
    const height = 9;
    const elevations = new Float32Array(width * height); // Flat 0 elevation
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
      bounds: {
        minLon,
        maxLon: minLon + lonStep,
        minLat: maxLat - latStep,
        maxLat
      }
    };
  }
}

describe("GlobeQuadtree Tile Lifecycle & Visibility Mechanics", () => {
  const provider = new MockTileProvider();
  const observerJFK: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 500 };
  const origin = new FloatingOrigin(observerJFK);

  it("initializes quadtree and performs bounded traversal", () => {
    const quadtree = new GlobeQuadtree(provider, origin, DEFAULT_BUDGET);
    const observerECEF = origin.currentObserverECEF;

    quadtree.update(observerECEF, observerECEF);

    const stats = quadtree.statistics;
    expect(stats.nodesVisited).toBeGreaterThan(0);
    expect(stats.nodesVisited).toBeLessThanOrEqual(DEFAULT_BUDGET.traversal);
    expect(stats.desiredTiles).toBeGreaterThan(0);

    quadtree.dispose();
  });

  it("verifies tile edge vertices match adjacent tiles in ECEF space", async () => {
    // Zoom 3 adjacent tiles (x=2, y=2) and (x=3, y=2)
    const keyA: TileKey = { zoom: 3, x: 2, y: 2 };
    const keyB: TileKey = { zoom: 3, x: 3, y: 2 };

    const tileA = await provider.getElevationTile(keyA);
    const tileB = await provider.getElevationTile(keyB);

    // Right edge of Tile A (column index width - 1) should match Left edge of Tile B (column index 0)
    for (let r = 0; r < tileA.height; r++) {
      const v = r / (tileA.height - 1);
      const latA = tileA.bounds.maxLat - v * (tileA.bounds.maxLat - tileA.bounds.minLat);
      const lonA = tileA.bounds.maxLon;

      const latB = tileB.bounds.maxLat - v * (tileB.bounds.maxLat - tileB.bounds.minLat);
      const lonB = tileB.bounds.minLon;

      expect(latA).toBeCloseTo(latB, 6);
      expect(lonA).toBeCloseTo(lonB, 6);

      const ecefA = geodeticToECEF({ latitude: latA, longitude: lonA, altitude: tileA.elevations[r * tileA.width + tileA.width - 1] });
      const ecefB = geodeticToECEF({ latitude: latB, longitude: lonB, altitude: tileB.elevations[r * tileB.width + 0] });

      expect(ecefA.x).toBeCloseTo(ecefB.x, 3);
      expect(ecefA.y).toBeCloseTo(ecefB.y, 3);
      expect(ecefA.z).toBeCloseTo(ecefB.z, 3);
    }
  });

  it("verifies tile local coordinates + mesh position match global ENU position", async () => {
    const key: TileKey = { zoom: 4, x: 5, y: 4 };
    const tileData = await provider.getElevationTile(key);

    const refGeo = origin.currentRefGeodetic;
    const centerGeo: GeodeticCoord = {
      latitude: (tileData.bounds.minLat + tileData.bounds.maxLat) / 2,
      longitude: (tileData.bounds.minLon + tileData.bounds.maxLon) / 2,
      altitude: 0
    };
    const centerECEF = geodeticToECEF(centerGeo);
    const centerENU = ecefToENU(centerECEF, refGeo);

    // Arbitrary sample vertex (NW corner: r=0, c=0)
    const cornerGeo: GeodeticCoord = {
      latitude: tileData.bounds.maxLat,
      longitude: tileData.bounds.minLon,
      altitude: tileData.elevations[0]
    };
    const cornerECEF = geodeticToECEF(cornerGeo);
    const cornerENU = ecefToENU(cornerECEF, refGeo);

    // Position relative to tile centre
    const localPosition = {
      x: cornerENU.east - centerENU.east,
      y: cornerENU.up - centerENU.up,
      z: cornerENU.north - centerENU.north
    };

    // Total ENU reconstructed position = centerENU + localPosition
    const reconstructedENU = {
      east: centerENU.east + localPosition.x,
      up: centerENU.up + localPosition.y,
      north: centerENU.north + localPosition.z
    };

    expect(reconstructedENU.east).toBeCloseTo(cornerENU.east, 3);
    expect(reconstructedENU.up).toBeCloseTo(cornerENU.up, 3);
    expect(reconstructedENU.north).toBeCloseTo(cornerENU.north, 3);
  });
});

describe("GlobeQuadtree flight-corridor prefetching", () => {
  const provider = new MockTileProvider();
  const observerJFK: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 8000 };

  /** A camera at the render origin looking north, so tiles ahead pass the frustum. */
  function lookingNorth(): THREE.PerspectiveCamera {
    const camera = new THREE.PerspectiveCamera(75, 1.6, 1, 5_000_000);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, 1);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    return camera;
  }

  /** Run a fixed number of frames and report how many tiles the traversal wanted. */
  function settle(corridorLengthMetres: number): number {
    const origin = new FloatingOrigin(observerJFK);
    const quadtree = new GlobeQuadtree(provider, origin, DEFAULT_BUDGET);
    quadtree.setCamera(lookingNorth());

    const observerECEF = origin.currentObserverECEF;
    const corridor =
      corridorLengthMetres === 0
        ? [observerECEF]
        : Array.from({ length: 6 }, (_, i) => {
            const ahead = ((i + 1) / 6) * corridorLengthMetres;
            return origin.renderLocalToECEF(new THREE.Vector3(0, 0, ahead));
          });

    for (let frame = 0; frame < 40; frame += 1) {
      quadtree.update(observerECEF, corridor);
    }

    const wanted = quadtree.statistics.desiredTiles;
    quadtree.dispose();
    return wanted;
  }

  it("wants more terrain when a flight path is projected ahead", () => {
    const stationary = settle(0);
    const flying = settle(300_000);

    expect(stationary).toBeGreaterThan(0);
    // A 300 km corridor pulls tiles along the whole predicted path up to higher
    // LOD, so the traversal reaches strictly more nodes than hovering does.
    expect(flying).toBeGreaterThan(stationary);
  });

  it("accepts a single point for a stationary observer", () => {
    const origin = new FloatingOrigin(observerJFK);
    const quadtree = new GlobeQuadtree(provider, origin, DEFAULT_BUDGET);
    quadtree.setCamera(lookingNorth());

    const observerECEF = origin.currentObserverECEF;
    quadtree.update(observerECEF, observerECEF);

    expect(quadtree.statistics.nodesVisited).toBeGreaterThan(0);
    quadtree.dispose();
  });

  it("keeps coarse horizon coverage resident through a 180-degree camera turn", async () => {
    class CountingProvider extends MockTileProvider {
      readonly requests = new Map<string, number>();

      override async getElevationTile(key: TileKey): Promise<TerrainTileData> {
        const id = `${key.zoom}/${key.x}/${key.y}`;
        this.requests.set(id, (this.requests.get(id) ?? 0) + 1);
        return super.getElevationTile(key);
      }
    }

    const counting = new CountingProvider();
    const origin = new FloatingOrigin({ latitude: 40.6413, longitude: -73.7781, altitude: 500 });
    const quadtree = new GlobeQuadtree(counting, origin, DEFAULT_BUDGET);
    const camera = lookingNorth();
    const observer = origin.currentObserverECEF;

    for (let frame = 0; frame < 100; frame += 1) {
      quadtree.setCamera(camera);
      quadtree.update(observer, observer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const northKeys = quadtree.group.children
      .filter((child) => child.visible)
      .map((child) => child.name.replace("globe-", ""));

    camera.lookAt(0, 0, -1);
    camera.updateMatrixWorld(true);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    for (let frame = 0; frame < 20; frame += 1) {
      quadtree.setCamera(camera);
      quadtree.update(observer, observer);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(quadtree.group.children.some((child) => child.visible)).toBe(true);
    }

    camera.lookAt(0, 0, 1);
    camera.updateMatrixWorld(true);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    quadtree.setCamera(camera);
    quadtree.update(observer, observer);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Previously resident tiles reactivate without another provider/build pass.
    for (const key of northKeys) expect(counting.requests.get(key)).toBe(1);
    quadtree.dispose();
  });
});

/**
 * These two invariants are what actually put the globe on screen. Both were
 * broken at once, and each one alone is enough to render nothing at all:
 *
 *  - An index past the end of the position attribute makes WebGL reject the
 *    *entire* drawElements call. One bad index out of 26,100 dropped every tile,
 *    while three.js still reported the draw and every JS-side check (visible,
 *    layers, frustum, material, matrixWorld) looked perfectly healthy.
 *  - Clockwise-from-above winding put the front face underground, so the default
 *    FrontSide material backface-culled the whole planet and downward raycasts
 *    passed straight through the terrain.
 */
describe("GlobeQuadtree tile geometry integrity", () => {
  /** Tiles with real relief, so triangle normals are meaningful. */
  const GRID = 17;

  class ReliefTileProvider implements EarthTileProvider {
    readonly name = "ReliefProvider";

    getHeightAt(): number {
      return 0;
    }

    async getElevationTile(key: TileKey): Promise<TerrainTileData> {
      const width = GRID;
      const height = GRID;
      const elevations = new Float32Array(width * height);
      for (let r = 0; r < height; r += 1) {
        for (let c = 0; c < width; c += 1) {
          elevations[r * width + c] = 400 * Math.sin(r * 0.7) * Math.cos(c * 0.5) + 1200;
        }
      }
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

  /**
   * Meshes plus the planet centre in the same render-local ENU frame. The frame
   * is anchored at the *observer*, not at each tile, so "up" is only +Y directly
   * underneath — a tile a quarter of the globe away has a horizontal up. Facing
   * has to be judged against the outward radial direction instead.
   */
  async function builtTiles(): Promise<{ meshes: THREE.Mesh[]; earthCentre: THREE.Vector3 }> {
    const origin = new FloatingOrigin({ latitude: 27.9881, longitude: 86.925, altitude: 9000 });
    const quadtree = new GlobeQuadtree(new ReliefTileProvider(), origin, DEFAULT_BUDGET);

    const camera = new THREE.PerspectiveCamera(75, 1.6, 1, 5_000_000);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, 1);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    quadtree.setCamera(camera);

    const observerECEF = origin.currentObserverECEF;
    for (let frame = 0; frame < 30; frame += 1) {
      quadtree.update(observerECEF, observerECEF);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const meshes = quadtree.group.children.filter(
      (child): child is THREE.Mesh => (child as THREE.Mesh).isMesh === true
    );
    expect(meshes.length).toBeGreaterThan(0);
    return { meshes, earthCentre: origin.ecefToRenderLocal({ x: 0, y: 0, z: 0 }) };
  }

  it("never emits an index past the end of the position attribute", async () => {
    const { meshes } = await builtTiles();
    for (const mesh of meshes) {
      const vertexCount = mesh.geometry.getAttribute("position").count;
      const index = mesh.geometry.index!;
      let maxIndex = -1;
      for (let i = 0; i < index.count; i += 1) {
        const value = index.getX(i);
        if (value > maxIndex) maxIndex = value;
      }
      expect(maxIndex).toBeLessThan(vertexCount);
    }
  });

  it("emits DEM terrain and climate attributes for every grid and skirt vertex", async () => {
    const { meshes } = await builtTiles();
    for (const mesh of meshes) {
      const positions = mesh.geometry.getAttribute("position");
      const terrain = mesh.geometry.getAttribute("aTerrain");
      const aridity = mesh.geometry.getAttribute("aAridity");
      const hydro = mesh.geometry.getAttribute("aHydroPixel");
      const surfaceUv = mesh.geometry.getAttribute("aSurfaceUv");
      expect(terrain.itemSize).toBe(3);
      expect(terrain.count).toBe(positions.count);
      expect(aridity.itemSize).toBe(1);
      expect(aridity.count).toBe(positions.count);
      expect(hydro.itemSize).toBe(3);
      expect(hydro.count).toBe(positions.count);
      expect(surfaceUv.itemSize).toBe(2);
      expect(surfaceUv.count).toBe(positions.count);
      for (let i = 0; i < surfaceUv.count; i += 1) {
        expect(surfaceUv.getX(i)).toBeGreaterThanOrEqual(0);
        expect(surfaceUv.getX(i)).toBeLessThanOrEqual(1);
        expect(surfaceUv.getY(i)).toBeGreaterThanOrEqual(0);
        expect(surfaceUv.getY(i)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("winds grid triangles so the front face points away from the planet", async () => {
    const { meshes, earthCentre } = await builtTiles();
    const edgeA = new THREE.Vector3();
    const edgeB = new THREE.Vector3();
    const normal = new THREE.Vector3();
    const outward = new THREE.Vector3();
    const shading = new THREE.Vector3();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();

    for (const mesh of meshes) {
      const position = mesh.geometry.getAttribute("position");
      const normals = mesh.geometry.getAttribute("normal");
      const index = mesh.geometry.index!;
      // Only the grid triangles; the skirts are deliberately vertical walls.
      const gridTriangles = (GRID - 1) * (GRID - 1) * 2;
      let checked = 0;

      for (let t = 0; t < gridTriangles; t += 7) {
        a.fromBufferAttribute(position, index.getX(t * 3));
        b.fromBufferAttribute(position, index.getX(t * 3 + 1));
        c.fromBufferAttribute(position, index.getX(t * 3 + 2));
        normal.crossVectors(edgeA.subVectors(b, a), edgeB.subVectors(c, a));
        // A tile touching a pole collapses its whole top row onto one point, so
        // those triangles have no area and no meaningful facing.
        if (normal.lengthSq() === 0) continue;
        normal.normalize();
        outward.copy(a).add(mesh.position).sub(earthCentre).normalize();
        expect(normal.dot(outward)).toBeGreaterThan(0.5);

        // computeVertexNormals() must agree, or lighting arrives from underground.
        shading.fromBufferAttribute(normals, index.getX(t * 3));
        expect(shading.dot(outward)).toBeGreaterThan(0.5);
        checked += 1;
      }

      expect(checked).toBeGreaterThan(0);
    }
  });
});
