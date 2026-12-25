import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { FloatingOrigin } from "../../src/game/FloatingOrigin";
import {
  OCCLUDER_RINGS,
  OCCLUDER_SEGMENTS,
  TerrainCloudOccluder,
  type OccluderGround
} from "../../src/game/TerrainCloudOccluder";
import { CLOUD_OCCLUDER_LAYER } from "../../src/world/weather/CloudCompositor";
import type { TileAddress } from "../../src/world/elevation/ElevationGrid";

const ORIGIN = { latitude: 45.9, longitude: 7.0, altitude: 0 };

/** A ridge 12 km north of the origin, 3,000 m high, over 400 m plains; nothing east of 7.5 E. */
function alps(): OccluderGround & { prefetched: TileAddress[] } {
  const prefetched: TileAddress[] = [];
  return {
    prefetched,
    sample(longitude: number, latitude: number) {
      if (longitude > 7.5) return undefined;
      const north = (latitude - ORIGIN.latitude) * 111_320;
      return 400 + 2_600 * Math.exp(-(((north - 12_000) / 3_000) ** 2));
    },
    prefetch(tiles: readonly TileAddress[]) {
      prefetched.push(...tiles);
    }
  };
}

/** Each vertex of the swapped-in mesh, as a geodetic position. */
function vertices(occluder: TerrainCloudOccluder, origin: FloatingOrigin) {
  occluder.mesh.updateMatrixWorld(true);
  const positions = occluder.mesh.geometry.getAttribute("position");
  const out: { latitude: number; longitude: number; altitude: number }[] = [];
  const vertex = new THREE.Vector3();
  for (let index = 0; index < positions.count; index += 1) {
    vertex.fromBufferAttribute(positions, index).applyMatrix4(occluder.mesh.matrixWorld);
    out.push(origin.renderLocalToGeodetic(vertex));
  }
  return out;
}

function build(occluder: TerrainCloudOccluder, camera: THREE.Vector3): number {
  let frames = 0;
  while (!occluder.mesh.visible || frames === 0) {
    occluder.update(camera, 400);
    frames += 1;
    if (frames > 100) break;
  }
  return frames;
}

describe("terrain cloud occluder", () => {
  it("is drawn only into the cloud compositor's depth pass", () => {
    const occluder = new TerrainCloudOccluder(alps(), new FloatingOrigin(ORIGIN, 3_000));
    expect(occluder.mesh.layers.isEnabled(CLOUD_OCCLUDER_LAYER)).toBe(true);
    expect(occluder.mesh.layers.isEnabled(0)).toBe(false);
  });

  it("follows the terrain just below it, amortised over a few frames", () => {
    const origin = new FloatingOrigin(ORIGIN, 3_000);
    const ground = alps();
    const occluder = new TerrainCloudOccluder(ground, origin);
    const frames = build(occluder, new THREE.Vector3(0, 2_000, 0));
    expect(frames).toBeGreaterThan(1);
    expect(frames).toBeLessThanOrEqual(10);
    const points = vertices(occluder, origin);
    expect(points).toHaveLength(1 + OCCLUDER_RINGS * OCCLUDER_SEGMENTS);
    let checked = 0;
    for (const point of points) {
      const truth = ground.sample(point.longitude, point.latitude);
      // Skip the edge of the test's data: the proxy's tangent-plane mapping
      // and exact geodesy differ by metres, which can straddle it.
      if (truth === undefined || Math.abs(point.longitude - 7.5) < 0.02) continue;
      // Below the terrain by the designed bias (20 m + 0.3% of distance), to
      // within 15 m even on the ridge's steepest flank 60 km out.
      const distance = Math.hypot(
        (point.latitude - ORIGIN.latitude) * 111_130,
        (point.longitude - ORIGIN.longitude) * 111_320 * Math.cos((ORIGIN.latitude * Math.PI) / 180)
      );
      expect(point.altitude).toBeLessThanOrEqual(truth + 1);
      expect(point.altitude).toBeGreaterThan(truth - (20 + distance * 0.003) - 15);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(points.length * 0.5);
    // The ridge stands out of the plain.
    expect(Math.max(...points.map((point) => point.altitude))).toBeGreaterThan(2_500);
  });

  it("sinks unknown terrain so it can never hide a cloud", () => {
    const origin = new FloatingOrigin(ORIGIN, 3_000);
    const occluder = new TerrainCloudOccluder(alps(), origin);
    build(occluder, new THREE.Vector3(0, 2_000, 0));
    const unknown = vertices(occluder, origin).filter((point) => point.longitude > 7.55);
    expect(unknown.length).toBeGreaterThan(0);
    for (const point of unknown) expect(point.altitude).toBeLessThan(400 - 1_000);
  });

  it("asks for coarse terrain out to its radius", () => {
    const ground = alps();
    const occluder = new TerrainCloudOccluder(ground, new FloatingOrigin(ORIGIN, 3_000));
    occluder.update(new THREE.Vector3(0, 2_000, 0), 400);
    expect(ground.prefetched.length).toBeGreaterThan(0);
    const levels = new Set(ground.prefetched.map((tile) => tile.level));
    expect(levels.size).toBe(1);
  });

  it("stays on the same ground across a floating-origin rebase", () => {
    const origin = new FloatingOrigin(ORIGIN, 3_000);
    const occluder = new TerrainCloudOccluder(alps(), origin);
    build(occluder, new THREE.Vector3(0, 2_000, 0));
    const before = vertices(occluder, origin);
    origin.setObserverRenderLocal(new THREE.Vector3(-8_000, 2_000, 6_000));
    const after = vertices(occluder, origin);
    expect(origin.currentRefGeodetic.latitude).not.toBeCloseTo(ORIGIN.latitude, 3);
    for (let index = 0; index < before.length; index += 97) {
      expect(after[index].latitude).toBeCloseTo(before[index].latitude, 6);
      expect(after[index].longitude).toBeCloseTo(before[index].longitude, 6);
      expect(after[index].altitude).toBeCloseTo(before[index].altitude, 0);
    }
  });
});
