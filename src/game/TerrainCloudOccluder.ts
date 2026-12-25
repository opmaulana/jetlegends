import * as THREE from "three";
import { CLOUD_OCCLUDER_LAYER } from "../world/weather/CloudCompositor";
import { geographicTilesCovering, type TileAddress } from "../world/elevation/ElevationGrid";
import { rebaseRenderPosition, renderFrameRotation, type FloatingOrigin } from "./FloatingOrigin";
import { geodeticToECEF, type ECEFCoord } from "../world/GeoCoordinates";

/** What the occluder reads the ground from: the terrain elevation service. */
export interface OccluderGround {
  sample(longitude: number, latitude: number): number | undefined;
  prefetch(tiles: readonly TileAddress[]): void;
}

/** Rings from the camera outward, spaced geometrically. */
export const OCCLUDER_RINGS = 40;
export const OCCLUDER_SEGMENTS = 48;
const INNER_RADIUS = 200;
export const OCCLUDER_RADIUS = 60_000;
/** Rings sampled per frame: a full rebuild every eight frames. */
const RINGS_PER_FRAME = 5;
/** Coarse grids that let mountains 60 km out hide clouds (about 0.7 degrees a tile). */
const COARSE_LEVEL = 8;
/** Where terrain is unknown, sink the proxy: missing data must never hide a cloud. */
const MISSING_DEPTH = 1_500;
const WGS84_A = 6_378_137;
const WGS84_E2 = 6.69437999014e-3;
const DEGREES = 180 / Math.PI;

/**
 * Cesium's terrain as depth for the overlay's clouds.
 *
 * The overlay shares no depth buffer with Cesium, so a cloud behind a mountain
 * used to paint straight over it. This keeps a polar grid of the terrain
 * around the camera, read from the same elevation grids the world uses, on
 * the cloud compositor's occluder layer only: the main pass never draws it,
 * and clouds stop where it is.
 *
 * Heights are O(1) grid lookups, sampled a few rings per frame into a back
 * buffer and swapped in whole, so the mesh never shows a half-updated seam.
 * Vertices are kept relative to the grid's centre in that centre's own
 * tangent frame (with Earth's curvature), so a floating-origin rebase only
 * moves and turns the mesh. The proxy sits slightly below the terrain, and
 * where no grid is resident yet it drops far below: it may fail to hide a
 * cloud, never hide one wrongly.
 */
export class TerrainCloudOccluder {
  readonly mesh: THREE.Mesh;
  private readonly geometry = new THREE.BufferGeometry();
  private readonly positions: THREE.BufferAttribute;
  private readonly pending = new Float32Array((1 + OCCLUDER_RINGS * OCCLUDER_SEGMENTS) * 3);
  private readonly radii: Float64Array;
  private readonly sines = new Float64Array(OCCLUDER_SEGMENTS);
  private readonly cosines = new Float64Array(OCCLUDER_SEGMENTS);
  private readonly removeRebase: () => unknown;
  private nextRing = 0;
  private centerLatitude = 0;
  private centerLongitude = 0;
  private centerHeight = 0;
  /** WGS84 radii of curvature at the centre: metres north and east per radian. */
  private meridionalRadius = WGS84_A;
  private primeVerticalRadius = WGS84_A;
  private readonly centerLocal = new THREE.Vector3();
  private readonly centerRotation = new THREE.Quaternion();
  private builds = 0;

  constructor(
    private readonly ground: OccluderGround,
    private readonly origin: FloatingOrigin
  ) {
    const ratio = Math.pow(OUTER_TO_INNER, 1 / (OCCLUDER_RINGS - 1));
    this.radii = Float64Array.from(
      { length: OCCLUDER_RINGS },
      (_, ring) => INNER_RADIUS * ratio ** ring
    );
    for (let segment = 0; segment < OCCLUDER_SEGMENTS; segment += 1) {
      const bearing = (segment / OCCLUDER_SEGMENTS) * Math.PI * 2;
      this.sines[segment] = Math.sin(bearing);
      this.cosines[segment] = Math.cos(bearing);
    }
    this.positions = new THREE.BufferAttribute(new Float32Array(this.pending.length), 3);
    this.positions.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute("position", this.positions);
    this.geometry.setIndex(gridIndices());
    this.mesh = new THREE.Mesh(this.geometry, new THREE.MeshBasicMaterial());
    this.mesh.name = "terrain-cloud-occluder";
    // Only the cloud compositor's depth pass sees it.
    this.mesh.layers.set(CLOUD_OCCLUDER_LAYER);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.visible = false;
    this.removeRebase = origin.onRebase((_delta, oldOrigin, newOrigin) =>
      this.rebase(oldOrigin, newOrigin)
    );
  }

  /** Completed rebuilds; telemetry. */
  get rebuilds(): number {
    return this.builds;
  }

  /**
   * Advance the rebuild by a few rings. `fallbackHeight` is the ground under
   * the camera, the reference unknown terrain is sunk below.
   */
  update(cameraPosition: THREE.Vector3, fallbackHeight: number): void {
    if (this.nextRing === 0) this.beginBuild(cameraPosition, fallbackHeight);
    const last = Math.min(OCCLUDER_RINGS, this.nextRing + RINGS_PER_FRAME);
    for (let ring = this.nextRing; ring < last; ring += 1) this.sampleRing(ring);
    this.nextRing = last;
    if (this.nextRing < OCCLUDER_RINGS) return;
    this.positions.array.set(this.pending);
    this.positions.needsUpdate = true;
    this.geometry.computeBoundingSphere();
    this.mesh.position.copy(this.centerLocal);
    this.mesh.quaternion.copy(this.centerRotation);
    this.mesh.visible = true;
    this.nextRing = 0;
    this.builds += 1;
  }

  dispose(): void {
    this.removeRebase();
    this.mesh.removeFromParent();
    this.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }

  private beginBuild(cameraPosition: THREE.Vector3, fallbackHeight: number): void {
    const center = this.origin.renderLocalToGeodetic(cameraPosition);
    this.centerLatitude = center.latitude;
    this.centerLongitude = center.longitude;
    const sinLatitude = Math.sin(center.latitude / DEGREES);
    const w = 1 - WGS84_E2 * sinLatitude * sinLatitude;
    this.meridionalRadius = (WGS84_A * (1 - WGS84_E2)) / (w * Math.sqrt(w));
    this.primeVerticalRadius = WGS84_A / Math.sqrt(w);
    this.centerHeight =
      this.ground.sample(center.longitude, center.latitude) ??
      (Number.isFinite(fallbackHeight) ? fallbackHeight : 0);
    // The mesh frame: the centre's tangent frame at ellipsoid height zero,
    // with the render convention (X west, Y up, Z north).
    const centerGeodetic = { latitude: center.latitude, longitude: center.longitude, altitude: 0 };
    this.origin.geodeticToRenderLocal(centerGeodetic, this.centerLocal);
    renderFrameRotation(
      geodeticToECEF(centerGeodetic),
      this.origin.currentOriginECEF,
      this.centerRotation
    );
    const latitudeSpan = (OCCLUDER_RADIUS / this.meridionalRadius) * DEGREES;
    const longitudeSpan = latitudeSpan / Math.max(0.05, Math.cos(center.latitude / DEGREES));
    this.ground.prefetch(
      geographicTilesCovering(
        {
          west: center.longitude - longitudeSpan,
          south: Math.max(-89.9, center.latitude - latitudeSpan),
          east: center.longitude + longitudeSpan,
          north: Math.min(89.9, center.latitude + latitudeSpan)
        },
        COARSE_LEVEL
      )
    );
    this.vertex(0, 0, 0, this.centerHeight);
  }

  private sampleRing(ring: number): void {
    const radius = this.radii[ring];
    const cosLatitude = Math.max(0.05, Math.cos(this.centerLatitude / DEGREES));
    const tanLatitude = Math.tan(this.centerLatitude / DEGREES);
    const m = this.meridionalRadius;
    const n = this.primeVerticalRadius;
    // A little below the terrain, more with distance where the grid is coarser.
    const bias = 20 + radius * 0.003;
    for (let segment = 0; segment < OCCLUDER_SEGMENTS; segment += 1) {
      const east = radius * this.sines[segment];
      const north = radius * this.cosines[segment];
      // Where the tangent-plane point really is, to second order: a straight
      // line east on the plane bends away from its parallel (280 m south
      // after 60 km at 46 degrees), so the height must be read there.
      const latitude =
        this.centerLatitude + (north / m - (east * east * tanLatitude) / (2 * m * n)) * DEGREES;
      const longitude =
        this.centerLongitude +
        (east / (n * cosLatitude) + (east * north * tanLatitude) / (m * n * cosLatitude)) * DEGREES;
      const sampled = this.ground.sample(longitude, latitude);
      const height = sampled === undefined ? this.centerHeight - MISSING_DEPTH : sampled - bias;
      this.vertex(1 + ring * OCCLUDER_SEGMENTS + segment, east, north, height);
    }
  }

  /** Store a vertex in the centre's tangent frame, dropped by Earth's curvature. */
  private vertex(index: number, east: number, north: number, height: number): void {
    // The surface falls away from the tangent plane with the radius of
    // curvature along each direction (Euler's formula).
    const drop =
      (east * east) / (2 * this.primeVerticalRadius) +
      (north * north) / (2 * this.meridionalRadius);
    this.pending[index * 3] = -east;
    this.pending[index * 3 + 1] = height - drop;
    this.pending[index * 3 + 2] = north;
  }

  private rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    const turn = renderFrameRotation(oldOrigin, newOrigin);
    rebaseRenderPosition(this.mesh.position, oldOrigin, newOrigin, this.mesh.position);
    this.mesh.quaternion.premultiply(turn);
    // A build under way was framed in the old origin: start it again.
    this.nextRing = 0;
  }
}

const OUTER_TO_INNER = OCCLUDER_RADIUS / INNER_RADIUS;

/** Triangles of the polar grid: a fan round the centre, then quads between rings. */
function gridIndices(): number[] {
  const indices: number[] = [];
  const at = (ring: number, segment: number) =>
    1 + ring * OCCLUDER_SEGMENTS + (segment % OCCLUDER_SEGMENTS);
  for (let segment = 0; segment < OCCLUDER_SEGMENTS; segment += 1) {
    indices.push(0, at(0, segment + 1), at(0, segment));
  }
  for (let ring = 0; ring < OCCLUDER_RINGS - 1; ring += 1) {
    for (let segment = 0; segment < OCCLUDER_SEGMENTS; segment += 1) {
      const a = at(ring, segment);
      const b = at(ring, segment + 1);
      const c = at(ring + 1, segment);
      const d = at(ring + 1, segment + 1);
      indices.push(a, b, c, b, d, c);
    }
  }
  return indices;
}
