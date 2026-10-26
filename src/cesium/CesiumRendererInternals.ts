/**
 * Cesium 1.129 renderer classes used by Jet Legends' custom GPU primitives.
 *
 * Cesium exports these at runtime but leaves them out of its public typings
 * (they back every built-in primitive and are the documented route for custom
 * rendering). Each member used is typed here and nowhere else, so an engine
 * upgrade has exactly one file to audit.
 */
import * as Cesium from "cesium";
import type {
  BoundingSphere,
  CullingVolume,
  Intersect,
  Matrix4,
  PixelDatatype,
  PixelFormat,
  PrimitiveType,
  TextureMagnificationFilter,
  TextureMinificationFilter
} from "cesium";

export interface CesiumContext {
  readonly webgl2: boolean;
  readonly floatingPointTexture: boolean;
}

export interface CesiumFrameState {
  readonly context: CesiumContext;
  readonly commandList: unknown[];
  readonly cullingVolume: CullingVolume;
  readonly passes: { render: boolean; pick: boolean };
  readonly frameNumber: number;
}

export interface CesiumGpuResource {
  destroy(): void;
  isDestroyed(): boolean;
}

export type CesiumVertexBuffer = CesiumGpuResource;

export interface CesiumVertexAttribute {
  index: number;
  vertexBuffer: CesiumVertexBuffer;
  componentsPerAttribute: number;
  componentDatatype: number;
  normalize?: boolean;
  offsetInBytes?: number;
  strideInBytes?: number;
}

export interface CesiumUniformMap {
  [name: string]: () => unknown;
}

export interface CesiumDrawCommand {
  vertexArray: CesiumGpuResource;
  shaderProgram: CesiumGpuResource;
  count: number;
  modelMatrix: Matrix4;
  boundingVolume: BoundingSphere;
  uniformMap: CesiumUniformMap;
}

interface CesiumRendererNamespace {
  Buffer: {
    createVertexBuffer(options: {
      context: CesiumContext;
      typedArray: ArrayBufferView;
      usage: number;
    }): CesiumVertexBuffer;
  };
  BufferUsage: { STATIC_DRAW: number };
  VertexArray: new (options: {
    context: CesiumContext;
    attributes: CesiumVertexAttribute[];
  }) => CesiumGpuResource;
  ShaderProgram: {
    fromCache(options: {
      context: CesiumContext;
      vertexShaderSource: string;
      fragmentShaderSource: string;
      attributeLocations: Record<string, number>;
    }): CesiumGpuResource;
  };
  RenderState: {
    fromCache(options: Record<string, unknown>): unknown;
  };
  DrawCommand: new (options: {
    vertexArray: CesiumGpuResource;
    shaderProgram: CesiumGpuResource;
    renderState: unknown;
    uniformMap: CesiumUniformMap;
    primitiveType: PrimitiveType;
    pass: number;
    modelMatrix: Matrix4;
    boundingVolume: BoundingSphere;
    count: number;
    owner: unknown;
    cull: boolean;
  }) => CesiumDrawCommand;
  Pass: { TRANSLUCENT: number; OPAQUE: number };
  Texture: new (options: {
    context: CesiumContext;
    width: number;
    height: number;
    pixelFormat: PixelFormat;
    pixelDatatype: PixelDatatype;
    flipY?: boolean;
    source: { arrayBufferView: ArrayBufferView; width: number; height: number };
    sampler: unknown;
  }) => CesiumGpuResource;
  Sampler: new (options: {
    wrapS: number;
    wrapT: number;
    minificationFilter: TextureMinificationFilter;
    magnificationFilter: TextureMagnificationFilter;
  }) => unknown;
  TextureWrap: { CLAMP_TO_EDGE: number };
}

export const CesiumRenderer = Cesium as unknown as CesiumRendererNamespace;

/** Whether a bounding sphere is at least partly inside the view. */
export function sphereVisible(
  frameState: CesiumFrameState,
  sphere: BoundingSphere,
  outside: Intersect
): boolean {
  return frameState.cullingVolume.computeVisibility(sphere) !== outside;
}
