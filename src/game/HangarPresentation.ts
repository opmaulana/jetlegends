import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { Aircraft } from "../aircraft/Aircraft";
import { loadAircraftModel, type RiggedAircraftModel } from "../aircraft/AircraftModel";
import { gearRestHeight } from "../aircraft/GearGeometry";

const HANGAR_URL = "/models/aircraft_hangar.glb";
const AIRCRAFT_URL = "/models/f22_raptor.glb";
const PILOT_URL = "/models/connor_hangar.glb";
// The included DA42 spans ~546 authored units versus 13.55 real metres.
const HANGAR_SCALE_MULTIPLIER = 2.5;
const HANGAR_AUTHORED_TO_METRES = (13.55 / 546) * HANGAR_SCALE_MULTIPLIER;
const PILOT_HEIGHT_METRES = 1.82;
const HANGAR_FLOOR_TOP = 0.56 * HANGAR_SCALE_MULTIPLIER;
// Sink the exported pivot just through the receiver so no idle frame can show
// a sub-pixel gap between the boot soles and their shared PCF shadow.
const PILOT_STAGE_Y = HANGAR_FLOOR_TOP - 0.96;

export interface HangarCameraPose {
  x: number;
  y: number;
  z: number;
  targetX: number;
  targetY: number;
  targetZ: number;
}

/** A restrained dolly arc: no orbit controls, zoom, scrolling, or free camera. */
export function hangarCameraPose(elapsedSeconds: number): HangarCameraPose {
  const arc = Math.sin(elapsedSeconds * 0.12);
  const rise = Math.sin(elapsedSeconds * 0.075 + 0.8);
  return {
    x: 3.57 + arc * 0.35,
    y: 4.76 + rise * 0.05,
    z: 15.16 - arc * 0.13,
    targetX: 0.7,
    targetY: 2.55,
    targetZ: -0.8
  };
}

/** Slow the authored standing idle without introducing frame-dependent drift. */
export function standingIdleTime(elapsedSeconds: number, durationSeconds: number): number {
  const duration = Math.max(0.001, durationSeconds);
  return (Math.max(0, elapsedSeconds) * 0.62) % duration;
}

/** All four DA42 sections in the source hangar have unique authored envelopes. */
export function isEmbeddedHangarAircraft(size: THREE.Vector3): boolean {
  const airframe = size.x > 500 && size.x < 590
    && size.y > 300 && size.y < 390
    && size.z > 80 && size.z < 115;
  const smallEquipment = size.x > 40 && size.x < 60
    && size.y > 90 && size.y < 105
    && size.z > 20 && size.z < 30;
  const wideEquipment = size.x > 270 && size.x < 285
    && size.y > 75 && size.y < 90
    && size.z > 20 && size.z < 30;
  return airframe || smallEquipment || wideEquipment;
}

/** Mixed SketchUp layers containing workshop furniture and loose floor props. */
export function isHangarInteriorProps(size: THREE.Vector3): boolean {
  const workshopLayer = size.x > 445 && size.x < 465
    && size.y > 1160 && size.y < 1180
    && size.z > 70 && size.z < 85;
  const loosePropLayer = size.x > 330 && size.x < 350
    && size.y > 1390 && size.y < 1415
    && size.z > 210 && size.z < 230;
  return workshopLayer || loosePropLayer;
}

/**
 * Dedicated main-menu presentation rendered through the game's existing
 * WebGL context. The flight scene and Cesium globe are not drawn while this is
 * active. Its final Raptor model is owned by this scene for the entire menu
 * session, so asynchronous world boot cannot reparent it or flash a fallback.
 */
export class HangarPresentation {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(50, 1, 0.1, 260);
  readonly ready: Promise<void>;

  private readonly loader = new GLTFLoader();
  private readonly focus = new THREE.Vector3();
  // Cockpit-side pilot position. Positive Z is toward the hangar camera, so
  // Connor stays visibly ahead of the intake/wing instead of being occluded by
  // the aircraft when viewed from the menu's fixed cinematic angle.
  private readonly pilotBase = new THREE.Vector3(1.7, PILOT_STAGE_Y, 6.05);
  private readonly environment: THREE.Texture;
  private readonly shadowCatcher: THREE.Mesh<THREE.PlaneGeometry, THREE.ShadowMaterial>;
  private hangarRoot: THREE.Object3D | null = null;
  private pilotRoot: THREE.Object3D | null = null;
  private pilotMixer: THREE.AnimationMixer | null = null;
  private pilotIdleDuration = 1;
  private displayAircraft: RiggedAircraftModel | null = null;
  private active = false;
  private disposed = false;

  constructor(
    private readonly player: Aircraft,
    renderer: THREE.WebGLRenderer
  ) {
    this.scene.background = new THREE.Color(0x070a0e);
    this.scene.fog = new THREE.Fog(0x070a0e, 28, 62);

    const pmrem = new THREE.PMREMGenerator(renderer);
    this.environment = pmrem.fromScene(new RoomEnvironment(), 0.035).texture;
    pmrem.dispose();
    this.scene.environment = this.environment;
    this.shadowCatcher = this.buildShadowCatcher();
    this.scene.add(this.shadowCatcher);
    this.buildLighting();
    this.ready = Promise.all([
      this.loadHangar().catch((error) => {
        console.warn("Hangar asset failed to load; keeping the presentation shell:", error);
      }),
      this.loadDisplayAircraft().catch((error) => {
        console.warn("Hangar Raptor failed to load:", error);
      }),
      this.loadPilot().catch((error) => {
        console.warn("Connor hangar character failed to load:", error);
      })
    ]).then(() => this.prepareFinalFrame(renderer));
  }

  setActive(active: boolean): void {
    if (this.disposed) return;
    if (active === this.active) return;
    this.active = active;
    this.player.group.visible = !active;
    if (active) this.restageAircraft();
  }

  /** Reapply the showroom pose after asynchronous airport boot work. */
  restageAircraft(): void {
    if (!this.displayAircraft) return;
    const orientation = new THREE.Quaternion();
    const restHeight = gearRestHeight(this.displayAircraft.gearLayout, orientation);
    this.displayAircraft.group.position.set(0, restHeight + HANGAR_FLOOR_TOP, 1.5);
    this.displayAircraft.group.quaternion.copy(orientation);
    this.displayAircraft.group.updateMatrixWorld(true);
  }

  update(elapsedSeconds: number): void {
    const pose = hangarCameraPose(elapsedSeconds);
    this.camera.position.set(pose.x, pose.y, pose.z);
    this.focus.set(pose.targetX, pose.targetY, pose.targetZ);
    this.camera.lookAt(this.focus);

    if (this.pilotRoot) {
      this.pilotRoot.position.copy(this.pilotBase);
      const faceCameraYaw = Math.atan2(
        this.camera.position.x - this.pilotBase.x,
        this.camera.position.z - this.pilotBase.z
      );
      this.pilotRoot.rotation.set(0, faceCameraYaw, 0);
      this.pilotMixer?.setTime(standingIdleTime(elapsedSeconds, this.pilotIdleDuration));
    }
    // The hangar jet is cold and chocked: no exhaust of any kind. Its plume
    // lives on the flying aircraft, which is not in this scene.
    this.displayAircraft?.update(0);
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }

  dispose(): void {
    this.disposed = true;
    this.player.group.visible = true;
    if (this.hangarRoot) disposeHierarchy(this.hangarRoot);
    if (this.pilotRoot) disposeHierarchy(this.pilotRoot);
    this.displayAircraft?.dispose();
    this.displayAircraft = null;
    this.pilotMixer = null;
    this.shadowCatcher.geometry.dispose();
    this.shadowCatcher.material.dispose();
    this.environment.dispose();
    this.scene.clear();
  }

  private buildLighting(): void {
    const hemisphere = new THREE.HemisphereLight(0xd7e4ed, 0x12151a, 0.4);
    this.scene.add(hemisphere);

    const key = new THREE.DirectionalLight(0xf4f8ff, 1.25);
    // A high, slightly off-axis hangar key keeps human-scale shadows attached
    // to the feet while retaining the Raptor's detailed planform silhouette.
    key.position.set(-4, 18, 10);
    key.target.position.set(0, 0, 4);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -10;
    key.shadow.camera.right = 10;
    key.shadow.camera.top = 11;
    key.shadow.camera.bottom = -5;
    key.shadow.camera.near = 1;
    key.shadow.camera.far = 50;
    key.shadow.bias = -0.00005;
    key.shadow.normalBias = 0.006;
    this.scene.add(key, key.target);

    const rim = new THREE.SpotLight(0x7cc8ff, 165, 90, 0.62, 0.7, 1.4);
    rim.position.set(8, 7, -12);
    rim.target.position.set(2, 2, -4);
    this.scene.add(rim, rim.target);

    const warm = new THREE.SpotLight(0xffc28b, 120, 70, 0.58, 0.8, 1.5);
    warm.position.set(-7, 6, 7);
    warm.target.position.set(-1, 2, 1);
    this.scene.add(warm, warm.target);
  }

  /**
   * Upload and render the complete presentation while React's opaque startup
   * screen still covers the canvas. GLTF completion alone does not warm shader
   * programs, textures or the first PCF shadow map; revealing at that boundary
   * is what made Connor, the Raptor and the hangar appear in separate frames.
   */
  private async prepareFinalFrame(renderer: THREE.WebGLRenderer): Promise<void> {
    if (this.disposed) return;
    this.restageAircraft();
    this.update(0);

    await renderer.compileAsync(this.scene, this.camera).catch((error) => {
      console.warn("Hangar shader warm-up fell back to first-frame compilation:", error);
    });

    // Leave several complete frames behind the loader so texture uploads,
    // animation skinning and the detailed shared shadow map are all settled.
    for (let frame = 0; frame < 4 && !this.disposed; frame += 1) {
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => {
          if (!this.disposed) {
            renderer.shadowMap.needsUpdate = true;
            renderer.render(this.scene, this.camera);
          }
          resolve();
        });
      });
    }
  }

  /**
   * Transparent receiver layered just above the authored floor. It preserves
   * the detailed PCF silhouette of the Raptor and Connor while the hangar
   * architecture itself remains excluded from the shadow pass.
   */
  private buildShadowCatcher(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShadowMaterial> {
    const material = new THREE.ShadowMaterial({ color: 0x080b0e, opacity: 0.4 });
    material.depthWrite = false;
    const receiver = new THREE.Mesh(new THREE.PlaneGeometry(34, 34), material);
    receiver.name = "hangarShadowCatcher";
    receiver.rotation.x = -Math.PI / 2;
    receiver.position.set(0, HANGAR_FLOOR_TOP + 0.012, 3.5);
    receiver.receiveShadow = true;
    receiver.renderOrder = 4;
    return receiver;
  }

  private async loadDisplayAircraft(): Promise<void> {
    const model = await loadAircraftModel(AIRCRAFT_URL, this.player.visualSpan);
    if (this.disposed) {
      model.dispose();
      return;
    }
    this.displayAircraft = model;
    model.group.name = "hangarRaptor";
    this.scene.add(model.group);
    this.restageAircraft();
  }

  private async loadHangar(): Promise<void> {
    const gltf = await this.loader.loadAsync(HANGAR_URL);
    const root = gltf.scene;
    if (this.disposed) {
      disposeHierarchy(root);
      return;
    }
    // GLTFLoader has already resolved the source's authoring-axis wrappers to
    // Three's Y-up space. Convert only the authored units to real metres; an
    // additional X rotation would stand the 35-metre floor upright as a wall.
    root.scale.setScalar(HANGAR_AUTHORED_TO_METRES);
    root.updateMatrixWorld(true);

    const bounds = new THREE.Box3().setFromObject(root);
    const centre = bounds.getCenter(new THREE.Vector3());
    root.position.x -= centre.x;
    root.position.y -= bounds.min.y;
    root.position.z -= centre.z;
    root.updateMatrixWorld(true);

    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.computeBoundingBox();
      const localSize = mesh.geometry.boundingBox?.getSize(new THREE.Vector3());
      // Keep only the authored shell, trusses, lamps and clean floor. The
      // bundled DA42 and mixed workshop/loose-prop layers stay out of view.
      if (localSize && (isEmbeddedHangarAircraft(localSize) || isHangarInteriorProps(localSize))) {
        mesh.visible = false;
        return;
      }
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        if (material instanceof THREE.MeshStandardMaterial) {
          material.envMapIntensity = 0.62;
          material.needsUpdate = true;
        }
      }
    });
    this.hangarRoot = root;
    this.scene.add(root);
  }

  private async loadPilot(): Promise<void> {
    const gltf = await this.loader.loadAsync(PILOT_URL);
    const root = gltf.scene;
    if (this.disposed) {
      disposeHierarchy(root);
      return;
    }
    root.updateMatrixWorld(true);
    const initial = new THREE.Box3().setFromObject(root);
    const height = Math.max(0.01, initial.max.y - initial.min.y);
    root.scale.setScalar(PILOT_HEIGHT_METRES / height);
    root.updateMatrixWorld(true);

    const bounds = new THREE.Box3().setFromObject(root);
    const centre = bounds.getCenter(new THREE.Vector3());
    root.position.set(-centre.x, -bounds.min.y, -centre.z);
    const pivot = new THREE.Group();
    pivot.name = "hangarPilotPivot";
    pivot.position.copy(this.pilotBase);
    pivot.add(root);

    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      // Connor and the Raptor share the exact same key-light shadow pipeline.
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    });

    const idleClip = gltf.animations.find((clip) => /standing|idle/i.test(clip.name))
      ?? gltf.animations[0];
    if (idleClip) {
      this.pilotMixer = new THREE.AnimationMixer(root);
      this.pilotIdleDuration = Math.max(0.001, idleClip.duration);
      const action = this.pilotMixer.clipAction(idleClip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.clampWhenFinished = false;
      action.play();
      this.pilotMixer.setTime(0);
    }

    this.pilotRoot = pivot;
    this.scene.add(pivot);
  }

}

function disposeHierarchy(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.geometry) geometries.add(mesh.geometry);
    const assigned = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of assigned) {
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
    }
  });
  for (const texture of textures) texture.dispose();
  for (const material of materials) material.dispose();
  for (const geometry of geometries) geometry.dispose();
}
