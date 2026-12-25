/**
 * The night city as one Cesium primitive.
 *
 * Each resident cell owns static GPU buffers (lamps, vehicle lights) and a
 * path texture, uploaded once within a per-frame byte budget. A frame then
 * costs one uniform refresh and at most two draw commands per visible cell —
 * no per-light CPU work, no BillboardCollections, no terrain clamping, and
 * motion that is smooth at any refresh rate because it is computed on the GPU
 * from the frame's own time.
 */
import {
  BlendEquation,
  BlendFunction,
  BoundingSphere,
  Cartesian3,
  ComponentDatatype,
  DepthFunction,
  Intersect,
  Matrix4,
  PixelDatatype,
  PixelFormat,
  PrimitiveType,
  TextureMagnificationFilter,
  TextureMinificationFilter
} from "cesium";
import {
  CesiumRenderer,
  sphereVisible,
  type CesiumContext,
  type CesiumDrawCommand,
  type CesiumFrameState,
  type CesiumGpuResource,
  type CesiumUniformMap,
  type CesiumVertexBuffer
} from "../CesiumRendererInternals";
import { PATH_TEXTURE_WIDTH, type LightFieldCell } from "../../world/lights/LightFieldBuilder";
import {
  LAMP_ATTRIBUTES,
  LAMP_VERTEX_SHADER,
  LIGHT_FRAGMENT_SHADER,
  POOL_ATTRIBUTES,
  POOL_FRAGMENT_SHADER,
  POOL_VERTEX_SHADER,
  TRAFFIC_ATTRIBUTES,
  TRAFFIC_VERTEX_SHADER
} from "./CityLightShaders";

/** Per-frame inputs; written by the owner, read by the uniform maps. */
export interface CityLightState {
  timeSeconds: number;
  lampIntensity: number;
  /** Stable lamp ranks at or below this are lit. */
  lampDensity: number;
  headlightIntensity: number;
  taillightIntensity: number;
  trafficActivity: number;
  trafficBudget: number;
  trafficMaxDistance: number;
  /** Atmospheric extinction per metre of eye distance. */
  extinction: number;
  maxPointSize: number;
  /** Multiplier on a lamp's light reaching the ground under it. */
  poolIntensity: number;
  /** How far a lamp's pool reaches, metres. */
  poolRadius: number;
  /** Lamp height above the ground it lights, metres. */
  lampHeight: number;
}

/** The four corners of a pool quad, drawn as a triangle strip. */
const POOL_CORNERS = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);

interface ResidentCell {
  payload: LightFieldCell;
  sphere: BoundingSphere;
  modelMatrix: Matrix4;
  centerWC: Cartesian3;
  resources: CesiumGpuResource[];
  lampCommand?: CesiumDrawCommand;
  poolCommand?: CesiumDrawCommand;
  trafficCommand?: CesiumDrawCommand;
  uploaded: boolean;
  bytes: number;
}

export interface CityLightFieldStats {
  residentCells: number;
  uploadedCells: number;
  pendingUploads: number;
  lamps: number;
  vehicleLights: number;
  gpuBytes: number;
  drawnCells: number;
  commands: number;
  poolCommands: number;
}

const ADDITIVE = {
  enabled: true,
  equationRgb: BlendEquation.ADD,
  equationAlpha: BlendEquation.ADD,
  functionSourceRgb: BlendFunction.ONE,
  functionSourceAlpha: BlendFunction.ONE,
  functionDestinationRgb: BlendFunction.ONE,
  functionDestinationAlpha: BlendFunction.ONE
};

export class CityLightField {
  show = true;
  lampsVisible = true;
  trafficVisible = true;
  /** Light pools need the terrain depth Cesium copies after drawing a globe. */
  poolsVisible = true;
  /** Upload at most this many bytes of new cell data per frame. */
  uploadBytesPerFrame = 1_500_000;
  readonly state: CityLightState = {
    timeSeconds: 0,
    lampIntensity: 0,
    lampDensity: 1,
    headlightIntensity: 0,
    taillightIntensity: 0,
    trafficActivity: 1,
    trafficBudget: 1,
    trafficMaxDistance: 9_000,
    extinction: 0,
    maxPointSize: 28,
    poolIntensity: 1.6,
    poolRadius: 26,
    lampHeight: 9
  };
  private readonly cells = new Map<string, ResidentCell>();
  private readonly uploadQueue: string[] = [];
  private lampProgram?: CesiumGpuResource;
  private trafficProgram?: CesiumGpuResource;
  private poolProgram?: CesiumGpuResource;
  /** Shared by every cell's pool quads. */
  private poolCorners?: CesiumVertexBuffer;
  private renderState?: unknown;
  private poolRenderState?: unknown;
  private readonly sharedUniforms: CesiumUniformMap;
  private drawnCells = 0;
  private commands = 0;
  private poolCommands = 0;
  private destroyed = false;

  constructor() {
    const state = this.state;
    this.sharedUniforms = {
      u_maxPointSize: () => state.maxPointSize,
      u_extinction: () => state.extinction
    };
  }

  /** Replace (or add) a cell's buffers; the upload happens in a later update(). */
  setCell(payload: LightFieldCell): void {
    this.removeCell(payload.key);
    const center = new Cartesian3(payload.center[0], payload.center[1], payload.center[2]);
    this.cells.set(payload.key, {
      payload,
      sphere: new BoundingSphere(center, payload.radiusMeters),
      modelMatrix: Matrix4.fromTranslation(center),
      centerWC: center,
      resources: [],
      uploaded: false,
      bytes:
        payload.lampPositions.byteLength +
        payload.lampParams.byteLength +
        payload.vehicleA.byteLength * 3 +
        payload.pathTexels.byteLength
    });
    this.uploadQueue.push(payload.key);
  }

  removeCell(key: string): void {
    const cell = this.cells.get(key);
    if (!cell) return;
    for (const resource of cell.resources) if (!resource.isDestroyed()) resource.destroy();
    this.cells.delete(key);
  }

  hasCell(key: string): boolean {
    return this.cells.has(key);
  }

  get cellKeys(): IterableIterator<string> {
    return this.cells.keys();
  }

  get stats(): CityLightFieldStats {
    let lamps = 0;
    let vehicleLights = 0;
    let gpuBytes = 0;
    let uploadedCells = 0;
    for (const cell of this.cells.values()) {
      lamps += cell.payload.lampCount;
      vehicleLights += cell.payload.vehicleLightCount;
      if (cell.uploaded) {
        uploadedCells += 1;
        gpuBytes += cell.bytes;
      }
    }
    return {
      residentCells: this.cells.size,
      uploadedCells,
      pendingUploads: this.uploadQueue.length,
      lamps,
      vehicleLights,
      gpuBytes,
      drawnCells: this.drawnCells,
      commands: this.commands,
      poolCommands: this.poolCommands
    };
  }

  update(frameState: CesiumFrameState): void {
    if (this.destroyed) return;
    const context = frameState.context;
    this.ensurePrograms(context);
    this.uploadPending(context);
    this.drawnCells = 0;
    this.commands = 0;
    this.poolCommands = 0;
    if (!this.show || !frameState.passes.render) return;
    const lamps = this.lampsVisible && this.state.lampIntensity > 0.002;
    const traffic =
      this.trafficVisible &&
      (this.state.headlightIntensity > 0.002 || this.state.taillightIntensity > 0.002);
    if (!lamps && !traffic) return;
    for (const cell of this.cells.values()) {
      if (!cell.uploaded || !sphereVisible(frameState, cell.sphere, Intersect.OUTSIDE)) continue;
      this.drawnCells += 1;
      // Pools first: they scale the ground, and must not scale the lamp sprites.
      if (lamps && this.poolsVisible && cell.poolCommand && this.state.poolIntensity > 0) {
        frameState.commandList.push(cell.poolCommand);
        this.commands += 1;
        this.poolCommands += 1;
      }
      if (lamps && cell.lampCommand) {
        frameState.commandList.push(cell.lampCommand);
        this.commands += 1;
      }
      if (traffic && cell.trafficCommand) {
        frameState.commandList.push(cell.trafficCommand);
        this.commands += 1;
      }
    }
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    for (const key of [...this.cells.keys()]) this.removeCell(key);
    this.uploadQueue.length = 0;
    this.lampProgram?.destroy();
    this.trafficProgram?.destroy();
    this.poolProgram?.destroy();
    this.poolCorners?.destroy();
    this.destroyed = true;
  }

  private ensurePrograms(context: CesiumContext): void {
    if (this.lampProgram && this.trafficProgram && this.poolProgram) return;
    this.lampProgram = CesiumRenderer.ShaderProgram.fromCache({
      context,
      vertexShaderSource: LAMP_VERTEX_SHADER,
      fragmentShaderSource: LIGHT_FRAGMENT_SHADER,
      attributeLocations: LAMP_ATTRIBUTES
    });
    this.trafficProgram = CesiumRenderer.ShaderProgram.fromCache({
      context,
      vertexShaderSource: TRAFFIC_VERTEX_SHADER,
      fragmentShaderSource: LIGHT_FRAGMENT_SHADER,
      attributeLocations: TRAFFIC_ATTRIBUTES
    });
    this.poolProgram = CesiumRenderer.ShaderProgram.fromCache({
      context,
      vertexShaderSource: POOL_VERTEX_SHADER,
      fragmentShaderSource: POOL_FRAGMENT_SHADER,
      attributeLocations: POOL_ATTRIBUTES
    });
    this.poolCorners = CesiumRenderer.Buffer.createVertexBuffer({
      context,
      typedArray: POOL_CORNERS,
      usage: CesiumRenderer.BufferUsage.STATIC_DRAW
    });
    this.poolCorners.vertexArrayDestroyable = false;
    this.renderState = CesiumRenderer.RenderState.fromCache({
      depthTest: { enabled: true, func: DepthFunction.LESS_OR_EQUAL },
      depthMask: false,
      blending: ADDITIVE
    });
    this.poolRenderState = CesiumRenderer.RenderState.fromCache({
      depthTest: { enabled: true, func: DepthFunction.LESS_OR_EQUAL },
      depthMask: false,
      blending: ADDITIVE
    });
  }

  private uploadPending(context: CesiumContext): void {
    let budget = this.uploadBytesPerFrame;
    while (this.uploadQueue.length > 0) {
      const key = this.uploadQueue[0];
      const cell = this.cells.get(key);
      if (!cell || cell.uploaded) {
        this.uploadQueue.shift();
        continue;
      }
      // Always admit one cell per frame, however large, so the queue drains.
      if (cell.bytes > budget && budget < this.uploadBytesPerFrame) break;
      this.uploadQueue.shift();
      this.upload(context, cell);
      budget -= cell.bytes;
      if (budget <= 0) break;
    }
  }

  private upload(context: CesiumContext, cell: ResidentCell): void {
    const { payload } = cell;
    const vertexBuffer = (typedArray: Float32Array): CesiumVertexBuffer =>
      CesiumRenderer.Buffer.createVertexBuffer({
        context,
        typedArray,
        usage: CesiumRenderer.BufferUsage.STATIC_DRAW
      });
    const attribute = (
      index: number,
      buffer: CesiumVertexBuffer,
      components: number,
      instanceDivisor?: number
    ) => ({
      index,
      vertexBuffer: buffer,
      componentsPerAttribute: components,
      componentDatatype: ComponentDatatype.FLOAT,
      instanceDivisor
    });
    const uniforms: CesiumUniformMap = { ...this.sharedUniforms };
    if (payload.lampCount > 0) {
      const positions = vertexBuffer(payload.lampPositions);
      const params = vertexBuffer(payload.lampParams);
      // Shared by the lamp sprites and the pool quads: the cell destroys them.
      positions.vertexArrayDestroyable = false;
      params.vertexArrayDestroyable = false;
      const vertexArray = new CesiumRenderer.VertexArray({
        context,
        attributes: [
          attribute(LAMP_ATTRIBUTES.position, positions, 3),
          attribute(LAMP_ATTRIBUTES.params, params, 4)
        ]
      });
      const poolArray = new CesiumRenderer.VertexArray({
        context,
        attributes: [
          attribute(POOL_ATTRIBUTES.corner, this.poolCorners!, 2),
          attribute(POOL_ATTRIBUTES.position, positions, 3, 1),
          attribute(POOL_ATTRIBUTES.params, params, 4, 1)
        ]
      });
      cell.resources.push(vertexArray, poolArray, positions, params);
      const state = this.state;
      cell.lampCommand = new CesiumRenderer.DrawCommand({
        vertexArray,
        shaderProgram: this.lampProgram!,
        renderState: this.renderState,
        uniformMap: {
          ...uniforms,
          u_lampDensity: () => state.lampDensity,
          u_lampIntensity: () => state.lampIntensity
        },
        primitiveType: PrimitiveType.POINTS,
        pass: CesiumRenderer.Pass.TRANSLUCENT,
        modelMatrix: cell.modelMatrix,
        boundingVolume: cell.sphere,
        count: payload.lampCount,
        owner: this,
        cull: true
      });
      cell.poolCommand = new CesiumRenderer.DrawCommand({
        vertexArray: poolArray,
        shaderProgram: this.poolProgram!,
        renderState: this.poolRenderState,
        uniformMap: {
          ...uniforms,
          u_centerWC: () => cell.centerWC,
          u_lampDensity: () => state.lampDensity,
          u_lampIntensity: () => state.lampIntensity,
          u_poolIntensity: () => state.poolIntensity,
          u_poolRadius: () => state.poolRadius,
          u_lampHeight: () => state.lampHeight
        },
        primitiveType: PrimitiveType.TRIANGLE_STRIP,
        pass: CesiumRenderer.Pass.TRANSLUCENT,
        modelMatrix: cell.modelMatrix,
        boundingVolume: cell.sphere,
        count: POOL_CORNERS.length / 2,
        instanceCount: payload.lampCount,
        owner: this,
        cull: true
      });
    }
    if (payload.vehicleLightCount > 0 && context.floatingPointTexture) {
      const pathTexture = new CesiumRenderer.Texture({
        context,
        width: PATH_TEXTURE_WIDTH,
        height: payload.pathTextureHeight,
        pixelFormat: PixelFormat.RGBA,
        pixelDatatype: PixelDatatype.FLOAT,
        flipY: false,
        source: {
          arrayBufferView: payload.pathTexels,
          width: PATH_TEXTURE_WIDTH,
          height: payload.pathTextureHeight
        },
        sampler: new CesiumRenderer.Sampler({
          wrapS: CesiumRenderer.TextureWrap.CLAMP_TO_EDGE,
          wrapT: CesiumRenderer.TextureWrap.CLAMP_TO_EDGE,
          minificationFilter: TextureMinificationFilter.NEAREST,
          magnificationFilter: TextureMagnificationFilter.NEAREST
        })
      });
      const a = vertexBuffer(payload.vehicleA);
      const b = vertexBuffer(payload.vehicleB);
      const c = vertexBuffer(payload.vehicleC);
      const vertexArray = new CesiumRenderer.VertexArray({
        context,
        attributes: [
          attribute(TRAFFIC_ATTRIBUTES.vehicleA, a, 4),
          attribute(TRAFFIC_ATTRIBUTES.vehicleB, b, 4),
          attribute(TRAFFIC_ATTRIBUTES.vehicleC, c, 4)
        ]
      });
      cell.resources.push(pathTexture, vertexArray);
      const state = this.state;
      cell.trafficCommand = new CesiumRenderer.DrawCommand({
        vertexArray,
        shaderProgram: this.trafficProgram!,
        renderState: this.renderState,
        uniformMap: {
          ...uniforms,
          u_paths: () => pathTexture,
          u_time: () => state.timeSeconds,
          u_activity: () => state.trafficActivity,
          u_trafficBudget: () => state.trafficBudget,
          u_headlightIntensity: () => state.headlightIntensity,
          u_taillightIntensity: () => state.taillightIntensity,
          u_trafficMaxDistance: () => state.trafficMaxDistance,
          u_centerWC: () => cell.centerWC
        },
        primitiveType: PrimitiveType.POINTS,
        pass: CesiumRenderer.Pass.TRANSLUCENT,
        modelMatrix: cell.modelMatrix,
        boundingVolume: cell.sphere,
        count: payload.vehicleLightCount,
        owner: this,
        cull: true
      });
    }
    // The CPU copies are no longer needed once on the GPU.
    cell.payload = {
      ...payload,
      lampPositions: new Float32Array(0),
      lampParams: new Float32Array(0),
      vehicleA: new Float32Array(0),
      vehicleB: new Float32Array(0),
      vehicleC: new Float32Array(0),
      pathTexels: new Float32Array(0)
    };
    cell.uploaded = true;
  }
}
