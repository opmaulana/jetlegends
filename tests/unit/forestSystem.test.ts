import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { FOREST_RENDER_LAYER, ForestSystem } from "../../src/world/ForestSystem";

function terrainMesh(): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([-50, 100, -50, 50, 100, -50, -50, 100, 50, 50, 100, 50], 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  geometry.setAttribute("aTerrain", new THREE.Float32BufferAttribute([100, 0.05, 0, 100, 0.05, 0, 100, 0.05, 0, 100, 0.05, 0], 3));
  geometry.userData.terrainGrid = {
    width: 2, height: 2,
    bounds: { minLat: -0.01, maxLat: 0.01, minLon: -0.01, maxLon: 0.01 }
  };
  return new THREE.Mesh(geometry);
}

describe("near-field forest", () => {
  it("parents a deterministic opaque instance batch to its terrain tile", () => {
    const forest = new ForestSystem("medium");
    const a = terrainMesh();
    const b = terrainMesh();
    const first = forest.buildForTile(a, 12345)!;
    const second = forest.buildForTile(b, 12345)!;
    const excluded = forest.buildForTile(terrainMesh(), 12345, () => false);
    expect(first.parent).toBe(a);
    expect(first.count).toBe(second.count);
    expect(first.layers.mask).toBe(1 << FOREST_RENDER_LAYER);
    expect((first.material as THREE.MeshStandardMaterial).transparent).toBe(false);
    expect(excluded).toBeNull();
    forest.removeFromTile(a);
    expect(a.children).toHaveLength(0);
    forest.dispose();
  });
});
