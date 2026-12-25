/**
 * Reduced-resolution, temporally accumulated rendering of the cloud field.
 *
 * Raymarched volumes are the most expensive pixels the overlay draws: a
 * cumulus deck around the aircraft is several full-screen boxes, each 30–40
 * steps of two to six texture fetches. Rendering them at full resolution, into
 * the MSAA framebuffer, re-shading every frame from scratch, is what made
 * flying through weather cost 13–30 ms of GPU time.
 *
 * Per frame, only while some cloud is visible:
 *
 * 1. Occluder depth: the opaque overlay meshes (aircraft, traffic) depth-only,
 *    at full resolution.
 * 2. Downsample that depth to cloud resolution, nearest occluder per texel.
 * 3. March the volumes and decks into a cloud-resolution MRT target, rays
 *    stopping at the occluder.
 * 4. Resolve temporally: reproject last frame's result, clamp, blend.
 * 5. The composite quad, drawn inside the overlay's own pass where the cloud
 *    meshes used to be, upsamples with nearest-depth filtering.
 */
import * as THREE from "three";
import type { LookGrade } from "../../game/postfx/LookGrade";
import {
  cloudCompositeFragmentShader,
  cloudResolveFragmentShader,
  fullScreenVertexShader,
  occluderDownsampleFragmentShader
} from "./CloudShaders";

/** Opaque meshes that clouds must stop at; assigned per frame from the occluder roots. */
export const CLOUD_OCCLUDER_LAYER = 21;

/** Share of the current frame in the accumulated result. */
const CURRENT_WEIGHT = 0.2;
/** A camera move larger than this in one frame is a cut, not motion. */
const CUT_DISTANCE_METRES = 2_000;
const SCALE_STEPS = [0.25, 0.34, 0.42, 0.5, 0.6, 0.75] as const;
const SCALE_CHANGE_INTERVAL_MS = 2_000;

export interface CloudCompositorStats {
  scale: number;
  width: number;
  height: number;
  frames: number;
  historyResets: number;
  occluderMeshes: number;
}

/** Whether this context can render the float targets the offscreen path needs. */
export function supportsOffscreenClouds(renderer: THREE.WebGLRenderer): boolean {
  return renderer.capabilities.isWebGL2 && renderer.extensions.has("EXT_color_buffer_float");
}

/** Snap a requested scale to a fixed ladder so the targets are not reallocated for noise. */
export function quantizeCloudScale(scale: number): number {
  let best: number = SCALE_STEPS[0];
  for (const step of SCALE_STEPS) if (step <= scale + 1e-6) best = step;
  return best;
}

/**
 * Opaque, depth-writing and not see-through. Transmissive glass (canopies,
 * terminal windows) is excluded: clouds belong behind it, and a transmissive
 * item would make three run a whole transmission pass inside the prepass.
 */
function isOccluderMaterial(material: THREE.Material): boolean {
  return (
    material.visible &&
    !material.transparent &&
    material.depthWrite &&
    material.alphaTest === 0 &&
    material.colorWrite &&
    !((material as THREE.MeshPhysicalMaterial).transmission > 0)
  );
}

function fullScreenPass(material: THREE.RawShaderMaterial): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
  );
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  return mesh;
}

function fullScreenMaterial(
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>
): THREE.RawShaderMaterial {
  return new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: fullScreenVertexShader,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false
  });
}

export class CloudCompositor {
  /** Drawn inside the overlay pass in the clouds' render-order slot. */
  readonly compositeMesh: THREE.Mesh;
  readonly stats: CloudCompositorStats = {
    scale: 0.5,
    width: 0,
    height: 0,
    frames: 0,
    historyResets: 0,
    occluderMeshes: 0
  };

  private readonly occluderTarget: THREE.WebGLRenderTarget;
  private readonly lowDepthTarget: THREE.WebGLRenderTarget;
  private readonly cloudTarget: THREE.WebGLRenderTarget;
  private history: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private readonly occluderMaterial = new THREE.MeshBasicMaterial({ colorWrite: false });
  private readonly downsample: THREE.Mesh;
  private readonly resolve: THREE.Mesh;
  private readonly downsampleMaterial: THREE.RawShaderMaterial;
  private readonly resolveMaterial: THREE.RawShaderMaterial;
  private readonly compositeMaterial: THREE.RawShaderMaterial;
  private readonly passCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private occluderRoots: () => readonly THREE.Object3D[] = () => [];
  private readonly drawingBuffer = new THREE.Vector2();
  private readonly previousViewProjection = new THREE.Matrix4();
  private readonly previousCameraPosition = new THREE.Vector3();
  private readonly scratchMatrix = new THREE.Matrix4();
  private readonly scratchMatrixB = new THREE.Matrix4();
  private readonly scratchVector = new THREE.Vector3();
  private readonly savedClearColor = new THREE.Color();
  private readonly savedLayers = new THREE.Layers();
  private historyValid = false;
  private requestedScale = 0.5;
  private lastScaleChangeMs = Number.NEGATIVE_INFINITY;
  private disposed = false;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType);
    this.occluderTarget = new THREE.WebGLRenderTarget(1, 1, {
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      depthTexture
    });
    this.lowDepthTarget = new THREE.WebGLRenderTarget(1, 1, {
      format: THREE.RedFormat,
      type: THREE.FloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false
    });
    this.cloudTarget = new THREE.WebGLRenderTarget(1, 1, {
      count: 2,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false
    });
    const historyTarget = () =>
      new THREE.WebGLRenderTarget(1, 1, {
        format: THREE.RGBAFormat,
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false
      });
    this.history = [historyTarget(), historyTarget()];

    this.downsampleMaterial = fullScreenMaterial(occluderDownsampleFragmentShader, {
      uDepth: { value: depthTexture },
      uRatio: { value: new THREE.Vector2(2, 2) },
      uNear: { value: 1 },
      uFar: { value: 1_000 }
    });
    this.resolveMaterial = fullScreenMaterial(cloudResolveFragmentShader, {
      uCurrent: { value: this.cloudTarget.textures[0] },
      uCurrentDepth: { value: this.cloudTarget.textures[1] },
      uHistory: { value: this.history[1].texture },
      uInverseViewProjectionRelative: { value: new THREE.Matrix4() },
      uPreviousViewProjectionRelative: { value: new THREE.Matrix4() },
      uCameraForward: { value: new THREE.Vector3(0, 0, -1) },
      uCloudMotion: { value: new THREE.Vector3() },
      uHistoryWeight: { value: 0 }
    });
    this.compositeMaterial = fullScreenMaterial(cloudCompositeFragmentShader, {
      uClouds: { value: this.history[0].texture },
      uLowDepth: { value: this.lowDepthTarget.texture },
      uFullDepth: { value: depthTexture },
      uNear: { value: 1 },
      uFar: { value: 1_000 },
      uGrade: { value: new THREE.Vector3(1, 1, 0) }
    });
    // Premultiplied "over" into the overlay, matching how its own transparent
    // materials accumulate in the default framebuffer.
    Object.assign(this.compositeMaterial, {
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor
    });
    this.downsample = fullScreenPass(this.downsampleMaterial);
    this.resolve = fullScreenPass(this.resolveMaterial);
    this.compositeMesh = fullScreenPass(this.compositeMaterial);
    this.compositeMesh.name = "volumetric-cloud-composite";
    this.compositeMesh.visible = false;
  }

  /** Cloud-resolution linear view depth of the nearest occluder; the volumes clamp their rays to it. */
  get occluderDepth(): THREE.Texture {
    return this.lowDepthTarget.texture;
  }

  /**
   * Roots of the opaque geometry clouds stop at, asked for every frame so a
   * replaced aircraft or airport is followed. Their meshes are re-classified
   * every frame too, so late-loading models and fading materials just work.
   */
  /** Grade the clouds with the world: saturation, contrast and the Purkinje shift. */
  setGrade(grade: LookGrade): void {
    (this.compositeMaterial.uniforms.uGrade.value as THREE.Vector3).set(
      grade.saturation,
      grade.contrast,
      grade.purkinje
    );
  }

  setOccluderRoots(roots: () => readonly THREE.Object3D[]): void {
    this.occluderRoots = roots;
  }

  /** Request a resolution scale; applied on a fixed ladder, at most every two seconds. */
  setScale(scale: number): void {
    this.requestedScale = quantizeCloudScale(scale);
  }

  /** Forget the accumulated result: origin rebase, teleport, or a camera cut. */
  invalidateHistory(): void {
    if (this.historyValid) this.stats.historyResets += 1;
    this.historyValid = false;
  }

  /**
   * Render this frame's clouds offscreen. `volumes` is the root holding the
   * cloud meshes (kept out of `scene`); `cloudMotion` is how far the wind
   * moved them since the previous frame, in render coordinates.
   */
  render(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    volumes: THREE.Object3D,
    cloudMotion: THREE.Vector3
  ): void {
    if (this.disposed) return;
    const renderer = this.renderer;
    this.resize();
    camera.updateMatrixWorld();

    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousShadowUpdate = renderer.shadowMap.needsUpdate;
    const previousBackground = scene.background;
    const previousOverride = scene.overrideMaterial;
    const previousAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.savedClearColor);
    this.savedLayers.mask = camera.layers.mask;
    renderer.autoClear = false;
    // The overlay's shadow map belongs to its own pass, not these.
    renderer.shadowMap.needsUpdate = false;

    // 1. Occluder depth.
    this.classifyOccluders();
    renderer.setRenderTarget(this.occluderTarget);
    renderer.clear(false, true, false);
    camera.layers.set(CLOUD_OCCLUDER_LAYER);
    scene.background = null;
    scene.overrideMaterial = this.occluderMaterial;
    renderer.render(scene, camera);
    scene.overrideMaterial = previousOverride;
    scene.background = previousBackground;
    camera.layers.mask = this.savedLayers.mask;

    // 2. Nearest occluder at cloud resolution.
    const near = camera.near;
    const far = camera.far;
    this.downsampleMaterial.uniforms.uNear.value = near;
    this.downsampleMaterial.uniforms.uFar.value = far;
    (this.downsampleMaterial.uniforms.uRatio.value as THREE.Vector2).set(
      this.drawingBuffer.x / this.stats.width,
      this.drawingBuffer.y / this.stats.height
    );
    renderer.setRenderTarget(this.lowDepthTarget);
    renderer.render(this.downsample, this.passCamera);

    // 3. Volumes and decks: their own root, never part of the overlay scene.
    renderer.setRenderTarget(this.cloudTarget);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.render(volumes, camera);

    // 4. Temporal resolve into the next history buffer.
    const [write, read] = this.history;
    this.updateReprojection(camera, cloudMotion);
    this.resolveMaterial.uniforms.uHistory.value = read.texture;
    renderer.setRenderTarget(write);
    renderer.render(this.resolve, this.passCamera);
    this.history = [read, write];
    this.historyValid = true;
    this.stats.frames += 1;

    // 5. The composite quad samples what was just resolved.
    this.compositeMaterial.uniforms.uClouds.value = write.texture;
    this.compositeMaterial.uniforms.uNear.value = near;
    this.compositeMaterial.uniforms.uFar.value = far;
    this.compositeMesh.visible = true;

    renderer.setRenderTarget(previousTarget);
    renderer.setClearColor(this.savedClearColor, previousAlpha);
    renderer.autoClear = previousAutoClear;
    renderer.shadowMap.needsUpdate = previousShadowUpdate;
  }

  /** No cloud is visible this frame: draw nothing and let the history lapse. */
  skip(): void {
    this.compositeMesh.visible = false;
    this.invalidateHistory();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.occluderTarget.depthTexture?.dispose();
    this.occluderTarget.dispose();
    this.lowDepthTarget.dispose();
    this.cloudTarget.dispose();
    for (const target of this.history) target.dispose();
    for (const mesh of [this.downsample, this.resolve, this.compositeMesh]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.occluderMaterial.dispose();
  }

  private resize(): void {
    this.renderer.getDrawingBufferSize(this.drawingBuffer);
    const now = performance.now();
    if (
      this.requestedScale !== this.stats.scale &&
      now - this.lastScaleChangeMs >= SCALE_CHANGE_INTERVAL_MS
    ) {
      this.stats.scale = this.requestedScale;
      this.lastScaleChangeMs = now;
    }
    const fullWidth = Math.max(1, this.drawingBuffer.x);
    const fullHeight = Math.max(1, this.drawingBuffer.y);
    const width = Math.max(1, Math.round(fullWidth * this.stats.scale));
    const height = Math.max(1, Math.round(fullHeight * this.stats.scale));
    if (this.occluderTarget.width !== fullWidth || this.occluderTarget.height !== fullHeight) {
      this.occluderTarget.setSize(fullWidth, fullHeight);
    }
    if (width === this.stats.width && height === this.stats.height) return;
    this.stats.width = width;
    this.stats.height = height;
    this.lowDepthTarget.setSize(width, height);
    this.cloudTarget.setSize(width, height);
    for (const target of this.history) target.setSize(width, height);
    this.invalidateHistory();
  }

  private classifyOccluders(): void {
    let count = 0;
    const visit = (object: THREE.Object3D) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (materials.every(isOccluderMaterial)) {
        mesh.layers.enable(CLOUD_OCCLUDER_LAYER);
        count += 1;
      } else {
        mesh.layers.disable(CLOUD_OCCLUDER_LAYER);
      }
    };
    for (const root of this.occluderRoots()) root.traverseVisible(visit);
    this.stats.occluderMeshes = count;
  }

  /**
   * Reprojection matrices in camera-relative coordinates: positions are offsets
   * from the current camera, built in doubles here, so a render origin
   * hundreds of kilometres away costs no shader precision.
   */
  private updateReprojection(camera: THREE.PerspectiveCamera, cloudMotion: THREE.Vector3): void {
    const uniforms = this.resolveMaterial.uniforms;
    const position = this.scratchVector.setFromMatrixPosition(camera.matrixWorld);
    const moved = position.distanceTo(this.previousCameraPosition);
    if (moved > CUT_DISTANCE_METRES) this.invalidateHistory();
    uniforms.uHistoryWeight.value = this.historyValid ? 1 - CURRENT_WEIGHT : 0;

    // Current: clip → direction relative to the camera (rotation-only view).
    const rotationOnlyView = this.scratchMatrix
      .copy(camera.matrixWorldInverse)
      .setPosition(0, 0, 0);
    (uniforms.uInverseViewProjectionRelative.value as THREE.Matrix4)
      .multiplyMatrices(camera.projectionMatrix, rotationOnlyView)
      .invert();
    (uniforms.uCameraForward.value as THREE.Vector3)
      .set(0, 0, -1)
      .transformDirection(camera.matrixWorld);
    (uniforms.uCloudMotion.value as THREE.Vector3).copy(cloudMotion);

    // Previous: view-projection of last frame, re-anchored on this camera.
    const anchor = this.scratchMatrixB.makeTranslation(
      position.x - this.previousCameraPosition.x,
      position.y - this.previousCameraPosition.y,
      position.z - this.previousCameraPosition.z
    );
    (uniforms.uPreviousViewProjectionRelative.value as THREE.Matrix4).multiplyMatrices(
      this.previousViewProjection,
      anchor
    );

    // Store this frame's camera-centred view-projection for the next frame.
    this.previousViewProjection.multiplyMatrices(camera.projectionMatrix, rotationOnlyView);
    this.previousCameraPosition.copy(position);
  }
}
