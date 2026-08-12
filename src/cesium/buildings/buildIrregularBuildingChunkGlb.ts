// Import the worker-safe generator directly. The buildings barrel also exports
// streamers and main-thread Cesium modules; pulling that whole graph into a
// module worker made Vite's development bundle reference Node's `global` and
// prevented every aggregate building chunk from being generated in-browser.
import { generateProceduralBuilding } from "../../world/buildings/ProceduralBuildingGenerator";
import type { IrregularBuildingInstance } from "./BuildingTypes";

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

/** Builds one non-instanced, multi-feature GPU mesh for a tile's arbitrary footprints. */
export function buildIrregularBuildingChunkGlb(input: {
  buildings: IrregularBuildingInstance[];
  longitudeDegrees: number;
  latitudeDegrees: number;
}): ArrayBuffer {
  if (input.buildings.length === 0) throw new Error("Cannot build an empty irregular chunk.");
  if (input.buildings.length > 4_096) {
    throw new Error(
      `Irregular chunk has ${input.buildings.length} buildings; split it below 4096.`
    );
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const facadeCoordinates: number[] = [];
  const featureParams: number[] = [];
  const indices: number[] = [];
  for (const instance of input.buildings) {
    const geometry = generateProceduralBuilding(instance.building, instance.stableSeed, {
      longitude: input.longitudeDegrees,
      latitude: input.latitudeDegrees
    });
    const vertexOffset = positions.length / 3;
    for (let index = 0; index < geometry.positions.length; index += 3) {
      positions.push(
        geometry.positions[index],
        geometry.positions[index + 1],
        geometry.positions[index + 2] + instance.baseHeightMeters
      );
      normals.push(
        geometry.normals[index],
        geometry.normals[index + 1],
        geometry.normals[index + 2]
      );
      const facadeOffset = (index / 3) * 2;
      facadeCoordinates.push(
        geometry.facadeCoordinates[facadeOffset],
        geometry.facadeCoordinates[facadeOffset + 1]
      );
      featureParams.push(instance.stableSeed % 65_521, instance.archetypeCode);
    }
    for (const index of geometry.indices) indices.push(vertexOffset + index);
  }

  const positionArray = new Float32Array(positions);
  const normalArray = new Float32Array(normals);
  const facadeArray = new Float32Array(facadeCoordinates);
  const featureArray = new Float32Array(featureParams);
  const indexArray = new Uint32Array(indices);
  const sources: ArrayBufferView[] = [
    positionArray,
    normalArray,
    facadeArray,
    featureArray,
    indexArray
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

  const positionRange = range(positionArray, 3);
  const bufferViews = slices.map((slice, index) => ({
    buffer: 0,
    byteOffset: slice.byteOffset,
    byteLength: slice.byteLength,
    target: index === 4 ? ELEMENT_ARRAY_BUFFER_TARGET : ARRAY_BUFFER_TARGET
  }));
  const gltf = {
    asset: { version: "2.0", generator: "Jet Legends Irregular Building Worker" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, TEXCOORD_1: 3 },
            indices: 4,
            material: 0,
            mode: 4
          }
        ]
      }
    ],
    materials: [
      {
        name: "Procedural irregular facade",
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
        count: positionArray.length / 3,
        type: "VEC3",
        min: positionRange.minimum,
        max: positionRange.maximum
      },
      { bufferView: 1, componentType: 5126, count: normalArray.length / 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: facadeArray.length / 2, type: "VEC2" },
      { bufferView: 3, componentType: 5126, count: featureArray.length / 2, type: "VEC2" },
      {
        bufferView: 4,
        componentType: 5125,
        count: indexArray.length,
        type: "SCALAR",
        min: [0],
        max: [positionArray.length / 3 - 1]
      }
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
