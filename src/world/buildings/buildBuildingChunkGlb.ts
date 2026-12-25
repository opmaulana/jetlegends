import type { BuildingInstance } from "./BuildingRenderTypes";

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const JSON_CHUNK_TYPE = 0x4e4f534a;
const BIN_CHUNK_TYPE = 0x004e4942;
const ARRAY_BUFFER_TARGET = 34962;
const ELEMENT_ARRAY_BUFFER_TARGET = 34963;

interface BinarySlice {
  byteOffset: number;
  byteLength: number;
}

function aligned4(value: number): number {
  return (value + 3) & ~3;
}

function range(values: Float32Array, stride: number): { minimum: number[]; maximum: number[] } {
  const minimum = new Array<number>(stride).fill(Number.POSITIVE_INFINITY);
  const maximum = new Array<number>(stride).fill(Number.NEGATIVE_INFINITY);
  for (let index = 0; index < values.length; index += stride) {
    for (let component = 0; component < stride; component += 1) {
      minimum[component] = Math.min(minimum[component], values[index + component]);
      maximum[component] = Math.max(maximum[component], values[index + component]);
    }
  }
  return { minimum, maximum };
}

/** Creates one instanced glTF mesh for an entire urban chunk. */
export function buildBuildingChunkGlb(buildings: BuildingInstance[]): ArrayBuffer {
  if (buildings.length === 0) throw new Error("Cannot build an empty building chunk.");
  if (buildings.length > 8_192) {
    throw new Error(`Building chunk has ${buildings.length} instances; split it below 8192.`);
  }

  const positions = new Float32Array([
    // South, north, west, east, bottom, top. Cuboid origin is at ground level.
    -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, -0.5, 1, -0.5, -0.5, 1, 0.5, 0.5, 0, -0.5, 0.5, 0, -0.5, 0.5,
    1, 0.5, 0.5, 1, -0.5, 0.5, 0, -0.5, -0.5, 0, -0.5, -0.5, 1, -0.5, 0.5, 1, 0.5, -0.5, 0, 0.5,
    0.5, 0, 0.5, 0.5, 1, 0.5, -0.5, 1, -0.5, 0.5, 0, 0.5, 0.5, 0, 0.5, -0.5, 0, -0.5, -0.5, 0, -0.5,
    -0.5, 1, 0.5, -0.5, 1, 0.5, 0.5, 1, -0.5, 0.5, 1
  ]);
  const normals = new Float32Array([
    0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, -1, 0, 0, -1, 0, 0,
    -1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1
  ]);
  const texCoords = new Float32Array([
    0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1
  ]);
  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11, 12, 13, 14, 12, 14, 15, 16, 17, 18, 16,
    18, 19, 20, 21, 22, 20, 22, 23
  ]);

  const translations = new Float32Array(buildings.length * 3);
  const rotations = new Float32Array(buildings.length * 4);
  const scales = new Float32Array(buildings.length * 3);
  const featureParams = new Float32Array(buildings.length * 4);
  const featureIds = new Uint32Array(buildings.length);
  buildings.forEach((building, index) => {
    const translationOffset = index * 3;
    translations[translationOffset] = building.eastMeters;
    translations[translationOffset + 1] = building.northMeters;
    translations[translationOffset + 2] = building.baseHeightMeters;

    const rotationOffset = index * 4;
    const halfHeading = building.headingRadians * 0.5;
    rotations[rotationOffset] = 0;
    rotations[rotationOffset + 1] = 0;
    rotations[rotationOffset + 2] = Math.sin(halfHeading);
    rotations[rotationOffset + 3] = Math.cos(halfHeading);

    const scaleOffset = index * 3;
    scales[scaleOffset] = Math.max(1.5, building.widthMeters);
    scales[scaleOffset + 1] = Math.max(1.5, building.depthMeters);
    scales[scaleOffset + 2] = Math.max(2.5, building.heightMeters);

    const parameterOffset = index * 4;
    featureParams[parameterOffset] = building.stableSeed ?? index;
    featureParams[parameterOffset + 1] = building.archetypeCode ?? 0;
    featureParams[parameterOffset + 2] =
      building.numFloors ?? Math.max(1, Math.round(building.heightMeters / 3.2));
    featureParams[parameterOffset + 3] = building.styleCode ?? 0;
    featureIds[index] = Math.floor((building.stableSeed ?? index) % 16_777_216);
  });

  const sources: ArrayBufferView[] = [
    positions,
    normals,
    texCoords,
    indices,
    translations,
    rotations,
    scales,
    featureParams,
    featureIds
  ];
  const slices: BinarySlice[] = [];
  let binaryLength = 0;
  for (const source of sources) {
    binaryLength = aligned4(binaryLength);
    slices.push({ byteOffset: binaryLength, byteLength: source.byteLength });
    binaryLength += source.byteLength;
  }
  binaryLength = aligned4(binaryLength);

  const binary = new Uint8Array(binaryLength);
  sources.forEach((source, index) => {
    binary.set(
      new Uint8Array(source.buffer, source.byteOffset, source.byteLength),
      slices[index].byteOffset
    );
  });

  const translationRange = range(translations, 3);
  const scaleRange = range(scales, 3);
  const bufferViews = slices.map((slice, index) => ({
    buffer: 0,
    byteOffset: slice.byteOffset,
    byteLength: slice.byteLength,
    target: index === 3 ? ELEMENT_ARRAY_BUFFER_TARGET : ARRAY_BUFFER_TARGET
  }));

  const gltf = {
    asset: { version: "2.0", generator: "Jet Legends GPU Building Chunk Builder" },
    extensionsUsed: ["EXT_mesh_gpu_instancing", "EXT_instance_features"],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        mesh: 0,
        extensions: {
          EXT_mesh_gpu_instancing: {
            attributes: {
              TRANSLATION: 4,
              ROTATION: 5,
              SCALE: 6,
              _FEATURE_PARAMS: 7,
              _FEATURE_ID_0: 8
            }
          },
          EXT_instance_features: {
            featureIds: [{ featureCount: 16_777_216, attribute: 0, label: "building" }]
          }
        }
      }
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
            mode: 4
          }
        ]
      }
    ],
    materials: [
      {
        name: "Procedural facade",
        pbrMetallicRoughness: {
          baseColorFactor: [0.5, 0.5, 0.5, 1],
          metallicFactor: 0.02,
          roughnessFactor: 0.8
        }
      }
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 24,
        type: "VEC3",
        min: [-0.5, -0.5, 0],
        max: [0.5, 0.5, 1]
      },
      { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 24, type: "VEC2", min: [0, 0], max: [1, 1] },
      {
        bufferView: 3,
        componentType: 5123,
        count: indices.length,
        type: "SCALAR",
        min: [0],
        max: [23]
      },
      {
        bufferView: 4,
        componentType: 5126,
        count: buildings.length,
        type: "VEC3",
        min: translationRange.minimum,
        max: translationRange.maximum
      },
      { bufferView: 5, componentType: 5126, count: buildings.length, type: "VEC4" },
      {
        bufferView: 6,
        componentType: 5126,
        count: buildings.length,
        type: "VEC3",
        min: scaleRange.minimum,
        max: scaleRange.maximum
      },
      { bufferView: 7, componentType: 5126, count: buildings.length, type: "VEC4" },
      { bufferView: 8, componentType: 5125, count: buildings.length, type: "SCALAR" }
    ],
    bufferViews,
    buffers: [{ byteLength: binaryLength }]
  };

  const encodedJson = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonLength = aligned4(encodedJson.byteLength);
  const totalLength = 12 + 8 + jsonLength + 8 + binaryLength;
  const glb = new ArrayBuffer(totalLength);
  const view = new DataView(glb);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, JSON_CHUNK_TYPE, true);

  const jsonTarget = new Uint8Array(glb, 20, jsonLength);
  jsonTarget.fill(0x20);
  jsonTarget.set(encodedJson);
  const binaryHeaderOffset = 20 + jsonLength;
  view.setUint32(binaryHeaderOffset, binaryLength, true);
  view.setUint32(binaryHeaderOffset + 4, BIN_CHUNK_TYPE, true);
  new Uint8Array(glb, binaryHeaderOffset + 8, binaryLength).set(binary);
  return glb;
}
