import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { SettlementSystem } from "../../src/world/SettlementSystem";
import { FOREST_RENDER_LAYER } from "../../src/world/ForestSystem";

function terrainMesh(size = 1_200): THREE.Mesh {
  const half = size / 2;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(
      [
        -half, 100, -half,
        half, 100, -half,
        -half, 100, half,
        half, 100, half
      ],
      3
    )
  );
  geometry.setAttribute(
    "normal",
    new THREE.Float32BufferAttribute(
      [
        0, 1, 0,
        0, 1, 0,
        0, 1, 0,
        0, 1, 0
      ],
      3
    )
  );
  geometry.setAttribute(
    "aTerrain",
    new THREE.Float32BufferAttribute(
      [
        100, 0.04, 0,
        100, 0.04, 0,
        100, 0.04, 0,
        100, 0.04, 0
      ],
      3
    )
  );
  geometry.userData.terrainGrid = {
    width: 2,
    height: 2,
    bounds: { minLat: -0.01, maxLat: 0.01, minLon: -0.01, maxLon: 0.01 }
  };
  return new THREE.Mesh(geometry);
}

function instanceHeights(mesh: THREE.InstancedMesh): number[] {
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const heights: number[] = [];
  for (let i = 0; i < mesh.count; i += 1) {
    mesh.getMatrixAt(i, matrix);
    matrix.decompose(position, rotation, scale);
    heights.push(scale.y);
  }
  return heights;
}

function maximumInstanceLength(mesh: THREE.InstancedMesh): number {
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  let maximum = 0;
  for (let i = 0; i < mesh.count; i += 1) {
    mesh.getMatrixAt(i, matrix);
    matrix.decompose(position, rotation, scale);
    maximum = Math.max(maximum, scale.x);
  }
  return maximum;
}

describe("settlement renderer", () => {
  it("builds bounded city fabric with a facade shader material", () => {
    const settlements = new SettlementSystem("high");
    const tile = terrainMesh();
    const buildings = settlements.buildForTile(tile, 12_345, 1_500);

    expect(buildings).not.toBeNull();
    expect(buildings!.parent).toBe(tile);
    expect(buildings!.count).toBeGreaterThan(0);
    expect(buildings!.count).toBeLessThanOrEqual(150);
    expect(buildings!.layers.mask).toBe(1 << FOREST_RENDER_LAYER);
    expect((buildings!.material as THREE.Material).customProgramCacheKey()).toBe("jl-settlement-facade-v3");

    const heights = instanceHeights(buildings!);
    expect(Math.max(...heights)).toBeLessThanOrEqual(64);
    expect(heights.some((height) => height < 18)).toBe(true);
    settlements.dispose();
  });

  it("does not leak buildings or roads into excluded airport footprints", () => {
    const settlements = new SettlementSystem("ultra");
    const tile = terrainMesh();
    const buildings = settlements.buildForTile(tile, 98_765, 12_000, () => false);

    expect(buildings).toBeNull();
    expect(tile.children).toHaveLength(0);
    settlements.dispose();
  });

  it("uses short road segments instead of full-tile road strips", () => {
    const settlements = new SettlementSystem("ultra");
    const tile = terrainMesh(2_400);
    const buildings = settlements.buildForTile(tile, 54_321, 9_000);

    expect(buildings).not.toBeNull();
    const roads = tile.children.find((child) => child.name === "settlement-road-grid") as THREE.InstancedMesh | undefined;
    expect(roads).toBeDefined();
    expect(roads!.count).toBeGreaterThan(4);
    expect(maximumInstanceLength(roads!)).toBeLessThan(1_000);
    settlements.dispose();
  });
});
