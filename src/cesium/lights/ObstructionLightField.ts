/**
 * Aviation obstruction lights on tall buildings, as one Cesium primitive.
 *
 * They used to be a BillboardCollection per building tile whose colours the
 * CPU rewrote every 100 ms. Each tile is now one static point buffer, and the
 * flash profile (`obstructionLightIntensity`) is evaluated per vertex from
 * simulation time, so a frame costs one draw command per visible tile and the
 * flashing is smooth at any refresh rate.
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
  PrimitiveType
} from "cesium";
import {
  CesiumRenderer,
  sphereVisible,
  type CesiumContext,
  type CesiumDrawCommand,
  type CesiumFrameState,
  type CesiumGpuResource
} from "../CesiumRendererInternals";
import type { ObstructionLightSet } from "../../world/buildings/BuildingAdmissionPlanner";
import { LIGHT_FRAGMENT_SHADER } from "./CityLightShaders";

export const OBSTRUCTION_VERTEX_SHADER = /* glsl */ `
  in vec3 position;
  in vec4 profile; // phaseSeconds, periodSeconds, whiteStrobe, unused

  uniform float u_time;
  uniform float u_night;
  uniform float u_maxDistance;

  out vec3 v_color;

  // Same pulse as BuildingObstructionLighting.obstructionLightIntensity.
  float pulse(float phase) {
    if (phase < 0.12) return 1.0 - phase / 0.12;
    if (phase < 0.22) return 0.24 * (1.0 - (phase - 0.12) / 0.1);
    return 0.08;
  }

  void main() {
    vec4 positionEC = czm_modelView * vec4(position, 1.0);
    float distance = length(positionEC.xyz);
    float fade = 1.0 - smoothstep(u_maxDistance * 0.85, u_maxDistance, distance);
    float phase = fract((u_time + profile.x) / max(profile.y, 0.1));
    float intensity = pulse(phase) * u_night * fade;
    if (intensity <= 0.002) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 1.0;
      v_color = vec3(0.0);
      return;
    }
    // Mounted on the roof edge: pull toward the eye so the roof cannot hide
    // its own light, while nearer buildings still occlude it.
    positionEC.xyz -= normalize(positionEC.xyz) * min(distance * 0.5, 3.0 + distance * 0.002);
    gl_Position = czm_projection * positionEC;
    gl_PointSize = 6.0 * czm_pixelRatio;
    vec3 color = profile.z > 0.5 ? vec3(1.0) : vec3(1.0, 0.165, 0.118);
    v_color = color * intensity * 1.6;
  }
`;

const ATTRIBUTES = { position: 0, profile: 1 } as const;

const ADDITIVE = {
  enabled: true,
  equationRgb: BlendEquation.ADD,
  equationAlpha: BlendEquation.ADD,
  functionSourceRgb: BlendFunction.ONE,
  functionSourceAlpha: BlendFunction.ONE,
  functionDestinationRgb: BlendFunction.ONE,
  functionDestinationAlpha: BlendFunction.ONE
};

interface ObstructionCell {
  lights: ObstructionLightSet;
  sphere: BoundingSphere;
  modelMatrix: Matrix4;
  /** Float32 positions relative to the sphere centre, built once on arrival. */
  relative: Float32Array;
  resources: CesiumGpuResource[];
  command?: CesiumDrawCommand;
}

export interface ObstructionLightFieldStats {
  tiles: number;
  lights: number;
  drawnTiles: number;
}

export class ObstructionLightField {
  show = true;
  /** Simulation seconds the flash phase runs on. */
  timeSeconds = 0;
  nightFactor = 0;
  maxDistanceMeters = 70_000;
  private readonly cells = new Map<string, ObstructionCell>();
  private readonly uploadQueue: string[] = [];
  private program?: CesiumGpuResource;
  private renderState?: unknown;
  private lights = 0;
  private drawnTiles = 0;
  private destroyed = false;

  set(key: string, lights: ObstructionLightSet | undefined): void {
    this.remove(key);
    if (!lights || lights.count === 0) return;
    const scratch = new Cartesian3();
    const points: Cartesian3[] = [];
    for (let index = 0; index < lights.count; index += 1) {
      points.push(
        Cartesian3.fromDegrees(
          lights.positions[index * 3],
          lights.positions[index * 3 + 1],
          lights.positions[index * 3 + 2],
          undefined,
          new Cartesian3()
        )
      );
    }
    const sphere = BoundingSphere.fromPoints(points);
    sphere.radius = Math.max(sphere.radius, 1);
    const relative = new Float32Array(lights.count * 3);
    points.forEach((point, index) => {
      Cartesian3.subtract(point, sphere.center, scratch);
      relative[index * 3] = scratch.x;
      relative[index * 3 + 1] = scratch.y;
      relative[index * 3 + 2] = scratch.z;
    });
    this.cells.set(key, {
      lights,
      sphere,
      modelMatrix: Matrix4.fromTranslation(sphere.center),
      relative,
      resources: []
    });
    this.lights += lights.count;
    this.uploadQueue.push(key);
  }

  remove(key: string): void {
    const cell = this.cells.get(key);
    if (!cell) return;
    for (const resource of cell.resources) if (!resource.isDestroyed()) resource.destroy();
    this.lights -= cell.lights.count;
    this.cells.delete(key);
  }

  clear(): void {
    for (const key of [...this.cells.keys()]) this.remove(key);
    this.uploadQueue.length = 0;
  }

  get stats(): ObstructionLightFieldStats {
    return { tiles: this.cells.size, lights: this.lights, drawnTiles: this.drawnTiles };
  }

  update(frameState: CesiumFrameState): void {
    if (this.destroyed) return;
    this.drawnTiles = 0;
    const context = frameState.context;
    this.ensureProgram(context);
    // Tiles are tens of lights: every queued upload is a few hundred bytes.
    while (this.uploadQueue.length > 0) {
      const cell = this.cells.get(this.uploadQueue.shift()!);
      if (cell && !cell.command) this.upload(context, cell);
    }
    if (!this.show || this.nightFactor <= 0.002 || !frameState.passes.render) return;
    for (const cell of this.cells.values()) {
      if (!cell.command || !sphereVisible(frameState, cell.sphere, Intersect.OUTSIDE)) continue;
      frameState.commandList.push(cell.command);
      this.drawnTiles += 1;
    }
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    this.clear();
    this.program?.destroy();
    this.destroyed = true;
  }

  private ensureProgram(context: CesiumContext): void {
    if (this.program) return;
    this.program = CesiumRenderer.ShaderProgram.fromCache({
      context,
      vertexShaderSource: OBSTRUCTION_VERTEX_SHADER,
      fragmentShaderSource: LIGHT_FRAGMENT_SHADER,
      attributeLocations: ATTRIBUTES
    });
    this.renderState = CesiumRenderer.RenderState.fromCache({
      depthTest: { enabled: true, func: DepthFunction.LESS_OR_EQUAL },
      depthMask: false,
      blending: ADDITIVE
    });
  }

  private upload(context: CesiumContext, cell: ObstructionCell): void {
    const buffer = (typedArray: Float32Array) =>
      CesiumRenderer.Buffer.createVertexBuffer({
        context,
        typedArray,
        usage: CesiumRenderer.BufferUsage.STATIC_DRAW
      });
    const positions = buffer(cell.relative);
    const profiles = buffer(cell.lights.profiles);
    const vertexArray = new CesiumRenderer.VertexArray({
      context,
      attributes: [
        {
          index: ATTRIBUTES.position,
          vertexBuffer: positions,
          componentsPerAttribute: 3,
          componentDatatype: ComponentDatatype.FLOAT
        },
        {
          index: ATTRIBUTES.profile,
          vertexBuffer: profiles,
          componentsPerAttribute: 4,
          componentDatatype: ComponentDatatype.FLOAT
        }
      ]
    });
    cell.resources.push(vertexArray);
    cell.command = new CesiumRenderer.DrawCommand({
      vertexArray,
      shaderProgram: this.program!,
      renderState: this.renderState,
      uniformMap: {
        u_time: () => this.timeSeconds,
        u_night: () => this.nightFactor,
        u_maxDistance: () => this.maxDistanceMeters
      },
      primitiveType: PrimitiveType.POINTS,
      pass: CesiumRenderer.Pass.TRANSLUCENT,
      modelMatrix: cell.modelMatrix,
      boundingVolume: cell.sphere,
      count: cell.lights.count,
      owner: this,
      cull: true
    });
  }
}
