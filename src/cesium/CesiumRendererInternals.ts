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

export type CesiumVertexBuffer = CesiumGpuResource & {
  /** False when several vertex arrays share the buffer; its owner destroys it. */
  vertexArrayDestroyable: boolean;
};

export interface CesiumVertexAttribute {
  index: number;
  vertexBuffer: CesiumVertexBuffer;
  componentsPerAttribute: number;
  componentDatatype: number;
  normalize?: boolean;
  offsetInBytes?: number;
  strideInBytes?: number;
  /** Advance once per instance instead of once per vertex. */
  instanceDivisor?: number;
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
    instanceCount?: number;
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

interface CesiumTonemappingStage {
  _isSupported(context: unknown): boolean;
}

interface CesiumPostProcessStagesInternals {
  /** The built-in tone stage; replaced whenever `tonemapper` is assigned. */
  readonly _tonemapping: CesiumTonemappingStage;
}

const BYPASSED = Symbol("jetLegendsToneBypass");

/**
 * Stop Cesium running its own tone stage while HDR rendering stays on, so the
 * post stages added after it receive scene radiance instead of display colour.
 * Cesium re-enables the stage every frame from the HDR flag, but runs it only
 * when its `_isSupported` agrees; this answers false for that one instance.
 * Returns false when the stage was already bypassed.
 */
export function bypassBuiltInTonemapping(stages: object): boolean {
  const stage = (stages as CesiumPostProcessStagesInternals)
    ._tonemapping as CesiumTonemappingStage & {
    [BYPASSED]?: true;
  };
  if (stage[BYPASSED]) return false;
  stage._isSupported = () => false;
  stage[BYPASSED] = true;
  return true;
}

/** Undo `bypassBuiltInTonemapping` for the stage currently installed. */
export function restoreBuiltInTonemapping(stages: object): void {
  const stage = (stages as CesiumPostProcessStagesInternals)
    ._tonemapping as CesiumTonemappingStage & {
    [BYPASSED]?: true;
  };
  if (!stage[BYPASSED]) return;
  // The override is an own property; removing it restores the prototype's.
  delete (stage as Partial<CesiumTonemappingStage>)._isSupported;
  delete stage[BYPASSED];
}
