import { describe, expect, it } from "vitest";
import { buildBuildingChunkGlb } from "../../src/cesium/buildings/buildBuildingChunkGlb";

interface ParsedChunkGltf {
  meshes: Array<{ primitives: unknown[] }>;
  nodes: Array<{
    extensions: {
      EXT_mesh_gpu_instancing: { attributes: Record<string, number> };
      EXT_instance_features: { featureIds: Array<{ featureCount: number }> };
    };
  }>;
  accessors: Array<{ count: number; max?: number[] }>;
}

function glbJson(buffer: ArrayBuffer): ParsedChunkGltf {
  const view = new DataView(buffer);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  expect(view.getUint32(4, true)).toBe(2);
  expect(view.getUint32(8, true)).toBe(buffer.byteLength);
  const jsonLength = view.getUint32(12, true);
  expect(view.getUint32(16, true)).toBe(0x4e4f534a);
  const json = new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)).trim();
  return JSON.parse(json) as ParsedChunkGltf;
}

describe("Cesium instanced building chunks", () => {
  it("packs every building into one mesh and one instanced node", () => {
    const gltf = glbJson(
      buildBuildingChunkGlb([
        {
          eastMeters: 12,
          northMeters: -8,
          baseHeightMeters: 2,
          widthMeters: 18,
          depthMeters: 12,
          heightMeters: 42,
          headingRadians: 0.4
        },
        {
          eastMeters: -35,
          northMeters: 20,
          baseHeightMeters: 1,
          widthMeters: 9,
          depthMeters: 14,
          heightMeters: 16,
          headingRadians: 1.2
        }
      ])
    );

    expect(gltf.meshes).toHaveLength(1);
    expect(gltf.meshes[0].primitives).toHaveLength(1);
    expect(gltf.nodes).toHaveLength(1);
    expect(gltf.nodes[0].extensions.EXT_mesh_gpu_instancing.attributes).toEqual({
      TRANSLATION: 4,
      ROTATION: 5,
      SCALE: 6,
      _FEATURE_PARAMS: 7
    });
    expect(gltf.nodes[0].extensions.EXT_instance_features.featureIds[0].featureCount).toBe(2);
    expect(gltf.accessors[4].count).toBe(2);
    expect(gltf.accessors[6].max).toEqual([18, 14, 42]);
    expect(gltf.accessors[7].count).toBe(2);
  });

  it("rejects empty chunks before scheduling GPU work", () => {
    expect(() => buildBuildingChunkGlb([])).toThrow("empty building chunk");
  });
});
