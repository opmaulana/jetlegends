/**
 * A GPU-less Cesium scene whose CPU paths are Cesium's own.
 *
 * The browser profiler cannot separate "Cesium is slow" from "we asked Cesium
 * to do something slow". This scene answers the second question headless: the
 * terrain mesh, the ray/triangle picking, the PrimitiveCollection events and
 * the Scene height-reference plumbing are the real Cesium 1.129 functions,
 * bound to a scene object that never touches WebGL. Only the GPU is fake.
 */
import {
  BillboardCollection,
  Cartographic,
  Ellipsoid,
  GeographicTilingScheme,
  HeightmapTerrainData,
  PrimitiveCollection,
  Ray,
  Rectangle,
  SceneMode,
  type Scene
} from "cesium";
import { GlobeSurfaceTile, ScenePrototype, type TerrainMesh } from "./cesiumInternals";

export interface TerrainTileSpec {
  /** Heightmap posts per side. Cesium World Terrain leaf tiles land between 33 and 65. */
  posts: number;
  /** Geographic tiling level. 15 is the leaf resolved under a 2,000 ft camera. */
  level: number;
  longitude: number;
  latitude: number;
}

export interface PickCounters {
  globeGetHeight: number;
  trianglesTested: number;
  heightCallbacksRegistered: number;
  primitiveWalks: number;
}

/** A real Cesium terrain tile mesh built with Cesium's own heightmap pipeline. */
export function buildTerrainMesh(spec: TerrainTileSpec): {
  mesh: TerrainMesh;
  rectangle: Rectangle;
  triangles: number;
} {
  const tilingScheme = new GeographicTilingScheme();
  const tile = tilingScheme.positionToTileXY(
    Cartographic.fromDegrees(spec.longitude, spec.latitude),
    spec.level
  );
  const posts = spec.posts;
  const buffer = new Float32Array(posts * posts);
  for (let row = 0; row < posts; row += 1) {
    for (let column = 0; column < posts; column += 1) {
      // Gentle urban relief: tens of metres, never flat (flat meshes pick early).
      buffer[row * posts + column] =
        18 + 9 * Math.sin(column * 0.37) + 6 * Math.cos(row * 0.29) + ((row * 31 + column * 17) % 7);
    }
  }
  const terrain = new HeightmapTerrainData({
    buffer,
    width: posts,
    height: posts,
    childTileMask: 0,
    structure: { heightScale: 1, heightOffset: 0, elementsPerHeight: 1, stride: 1 }
  });
  const mesh = (
    terrain as unknown as {
      _createMeshSync(options: Record<string, unknown>): TerrainMesh;
    }
  )._createMeshSync({ tilingScheme, x: tile!.x, y: tile!.y, level: spec.level });
  return {
    mesh,
    rectangle: tilingScheme.tileXYToRectangle(tile!.x, tile!.y, spec.level),
    triangles: mesh.indices.length / 3
  };
}

/**
 * `globe.getHeight` exactly as Cesium 1.129 performs it once the quadtree walk
 * has found the leaf: one ray, every triangle of the rendered mesh.
 */
export function createRealGlobePick(
  mesh: TerrainMesh,
  counters: PickCounters,
  rectangle?: Rectangle
): (cartographic: Cartographic) => number | undefined {
  const ellipsoid = Ellipsoid.WGS84;
  const surfaceTile = { renderedMesh: mesh };
  const pick = GlobeSurfaceTile.prototype.pick;
  const ray = new Ray();
  const scratch = new Cartographic();
  const triangles = mesh.indices.length / 3;
  return (cartographic) => {
    counters.globeGetHeight += 1;
    counters.trianglesTested += triangles;
    // One leaf mesh stands in for the whole loaded quadtree: wrap the query
    // into it so every call hits, as a real leaf under the point would.
    let longitude = cartographic.longitude;
    let latitude = cartographic.latitude;
    if (rectangle) {
      const wrap = (value: number, start: number, span: number) =>
        start + ((((value - start) % span) + span) % span);
      longitude = wrap(longitude, rectangle.west, rectangle.width);
      latitude = wrap(latitude, rectangle.south, rectangle.height);
    }
    const surface = Cartographic.toCartesian(new Cartographic(longitude, latitude, 0));
    ellipsoid.geodeticSurfaceNormal(surface, ray.direction);
    ellipsoid.getSurfaceNormalIntersectionWithZAxis(surface, 11_500, ray.origin);
    const hit = pick.call(surfaceTile, ray, SceneMode.SCENE3D, undefined, false);
    if (!hit) return undefined;
    return ellipsoid.cartesianToCartographic(hit, scratch)?.height;
  };
}

/** Inert stand-in for a road batch / building model: occupies a slot, draws nothing. */
export function inertPrimitive(): Record<string, unknown> {
  let destroyed = false;
  return {
    show: true,
    update: () => undefined,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
    }
  };
}

export interface FakeScene {
  scene: Record<string, unknown>;
  primitives: PrimitiveCollection;
  counters: PickCounters;
  getHeight: (cartographic: Cartographic) => number | undefined;
}

/**
 * Scene whose `getHeight` / `updateHeight` are Cesium's real implementations,
 * so a RELATIVE_TO_GROUND billboard pays exactly what it pays in the game:
 * a walk over every scene primitive, a terrain pick, and two listeners on the
 * scene-wide primitiveAdded / primitiveRemoved events.
 */
export function createFakeScene(
  mesh: TerrainMesh,
  residentPrimitives: number,
  rectangle?: Rectangle
): FakeScene {
  const counters: PickCounters = {
    globeGetHeight: 0,
    trianglesTested: 0,
    heightCallbacksRegistered: 0,
    primitiveWalks: 0
  };
  const getHeight = createRealGlobePick(mesh, counters, rectangle);
  const primitives = new PrimitiveCollection({ destroyPrimitives: false });
  for (let index = 0; index < residentPrimitives; index += 1) primitives.add(inertPrimitive());

  const quadtreeCallbacks: unknown[] = [];
  const globe = {
    show: true,
    getHeight,
    _surface: {
      // QuadtreePrimitive.updateHeight: the callback is retained and re-run
      // whenever a finer terrain tile under it loads.
      updateHeight(_cartographic: Cartographic, callback: unknown) {
        counters.heightCallbacksRegistered += 1;
        quadtreeCallbacks.push(callback);
        return () => {
          const index = quadtreeCallbacks.indexOf(callback);
          if (index >= 0) quadtreeCallbacks.splice(index, 1);
        };
      }
    }
  };
  const scene = {
    _globe: globe,
    globe,
    primitives,
    _ellipsoid: Ellipsoid.WGS84,
    ellipsoid: Ellipsoid.WGS84,
    frameState: { mode: SceneMode.SCENE3D },
    mode: SceneMode.SCENE3D,
    _context: undefined
  } as Record<string, unknown>;
  const realGetHeight = ScenePrototype.getHeight;
  scene.getHeight = function (cartographic: Cartographic, heightReference: number) {
    counters.primitiveWalks += 1;
    return realGetHeight.call(this, cartographic, heightReference);
  };
  scene.updateHeight = ScenePrototype.updateHeight;
  return { scene, primitives, counters, getHeight };
}

/** Real BillboardCollection bound to the fake scene (no WebGL until update()). */
export function sceneBillboards(fake: FakeScene): BillboardCollection {
  return new BillboardCollection({ scene: fake.scene as unknown as Scene });
}
