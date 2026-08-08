import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

let kitPromise: Promise<THREE.Group> | null = null;

function loadKit(): Promise<THREE.Group> {
  kitPromise ??= new Promise((resolve, reject) => {
    new GLTFLoader().load("/assets/airport/airport_pack_total.glb", (gltf) => resolve(gltf.scene), undefined, reject);
  });
  return kitPromise;
}

function normalizedClone(source: THREE.Object3D, longestSide: number): THREE.Object3D {
  const clone = source.clone(true);
  clone.position.set(0, 0, 0);
  clone.quaternion.identity();
  clone.scale.setScalar(1);
  clone.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(clone);
  const size = bounds.getSize(new THREE.Vector3());
  const scale = longestSide / Math.max(0.001, size.x, size.y, size.z);
  clone.scale.setScalar(scale);
  clone.updateMatrixWorld(true);
  const centered = new THREE.Box3().setFromObject(clone).getCenter(new THREE.Vector3());
  clone.position.set(-centered.x, -new THREE.Box3().setFromObject(clone).min.y, -centered.z);
  clone.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
  });
  return clone;
}

/** Add selected user-provided airport-pack elements without importing its demo layout. */
export async function decorateFromAirportPack(
  group: THREE.Group,
  className: "large" | "medium" | "small",
  apronX: number,
  apronZ: number
): Promise<void> {
  try {
    const source = await loadKit();
    if (!group.parent) return;
    const names = className === "small"
      ? ["04.Hangar_AIRPORT_0"]
      : ["02.ControlTower_AIRPORT_0", "04.Hangar_AIRPORT_0", "19.Firetruck_AIRPORT_0", "20.PassengerBus_AIRPORT_0"];
    const sizes = [55, 70, 9, 12];
    names.forEach((name, index) => {
      const object = source.getObjectByName(name);
      if (!object) return;
      const clone = normalizedClone(object, sizes[index]);
      clone.position.add(new THREE.Vector3(apronX + index * 28, 0.25, apronZ + (index % 2) * 24));
      group.add(clone);
    });
  } catch {
    // The procedural airport remains complete if the optional reference kit is unavailable.
  }
}
