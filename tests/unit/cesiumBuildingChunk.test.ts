import { describe, expect, it } from "vitest";
import { buildBuildingChunkGlb } from "../../src/cesium/buildings/buildBuildingChunkGlb";
import { buildIrregularBuildingChunkGlb } from "../../src/cesium/buildings/buildIrregularBuildingChunkGlb";

interface ParsedChunkGltf {
  meshes: Array<{ primitives: unknown[] }>;
  nodes: Array<{
    extensions: {
      EXT_mesh_gpu_instancing: { attributes: Record<string, number> };
      EXT_instance_features: { featureIds: Array<{ featureCount: number }> };
    };
  }>;
  accessors: Array<{
    bufferView: number;
    componentType: number;
    count: number;
    max?: number[];
  }>;
  bufferViews: Array<{ byteOffset: number; byteLength: number }>;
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

function uint32Accessor(buffer: ArrayBuffer, accessorIndex: number): number[] {
  const gltf = glbJson(buffer);
  const accessor = gltf.accessors[accessorIndex];
  expect(accessor.componentType).toBe(5125);
  const bufferView = gltf.bufferViews[accessor.bufferView];
  const view = new DataView(buffer);
  const jsonLength = view.getUint32(12, true);
  const binaryByteOffset = 20 + jsonLength + 8 + bufferView.byteOffset;
  return Array.from(
    new Uint32Array(buffer, binaryByteOffset, accessor.count)
  );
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
      _FEATURE_PARAMS: 7,
      _FEATURE_ID_0: 8
    });
    expect(gltf.nodes[0].extensions.EXT_instance_features.featureIds[0].featureCount).toBe(
      16_777_216
    );
    expect(gltf.accessors[4].count).toBe(2);
    expect(gltf.accessors[6].max).toEqual([18, 14, 42]);
    expect(gltf.accessors[7].count).toBe(2);
    expect(gltf.accessors[8].count).toBe(2);
  });

  it("preserves semantic feature IDs when the same buildings stream in a different order", () => {
    const first = {
      eastMeters: 12,
      northMeters: -8,
      baseHeightMeters: 2,
      widthMeters: 18,
      depthMeters: 12,
      heightMeters: 42,
      headingRadians: 0.4,
      stableSeed: 9_876_543
    };
    const second = {
      eastMeters: -35,
      northMeters: 20,
      baseHeightMeters: 1,
      widthMeters: 9,
      depthMeters: 14,
      heightMeters: 16,
      headingRadians: 1.2,
      stableSeed: 1_234_567
    };

    const forward = buildBuildingChunkGlb([first, second]);
    const reverse = buildBuildingChunkGlb([second, first]);

    expect(uint32Accessor(forward, 8)).toEqual([9_876_543, 1_234_567]);
    expect(uint32Accessor(reverse, 8)).toEqual([1_234_567, 9_876_543]);
  });

  it("rejects empty chunks before scheduling GPU work", () => {
    expect(() => buildBuildingChunkGlb([])).toThrow("empty building chunk");
  });

  it("packs courtyard footprints and pitched roofs into one worker GLB mesh", () => {
    const gltf = glbJson(
      buildIrregularBuildingChunkGlb({
        longitudeDegrees: -74.01,
        latitudeDegrees: 40.71,
        buildings: [
          {
            building: {
              id: "overture:building:real-courtyard",
              footprint: {
                type: "Polygon",
                polygons: [
                  {
                    outer: [
                      { longitude: -74.01, latitude: 40.71 },
                      { longitude: -74.009, latitude: 40.71 },
                      { longitude: -74.009, latitude: 40.711 },
                      { longitude: -74.01, latitude: 40.711 },
                      { longitude: -74.01, latitude: 40.71 }
                    ],
                    holes: [
                      [
                        { longitude: -74.0098, latitude: 40.7102 },
                        { longitude: -74.0092, latitude: 40.7102 },
                        { longitude: -74.0092, latitude: 40.7108 },
                        { longitude: -74.0098, latitude: 40.7108 },
                        { longitude: -74.0098, latitude: 40.7102 }
                      ]
                    ]
                  }
                ]
              },
              sources: [{ dataset: "OpenStreetMap", recordId: "w1" }],
              archetype: "residential",
              heightMeters: 24,
              roof: { shape: "gabled", heightMeters: 3 },
              semanticConfidence: 0.9
            },
            baseHeightMeters: 7,
            stableSeed: 1234,
            archetypeCode: 0,
            styleCode: 2
          }
        ]
      })
    );

    expect(gltf.nodes).toHaveLength(1);
    expect(gltf.meshes).toHaveLength(1);
    expect(gltf.meshes[0].primitives).toHaveLength(1);
    expect(gltf.accessors[0].count).toBeGreaterThan(100);
    expect(gltf.accessors[0].max?.[2]).toBeCloseTo(31);
  });
});
