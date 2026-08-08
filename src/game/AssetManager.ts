import * as THREE from "three";

export class AssetManager {
  private readonly materials = new Map<string, THREE.Material>();

  material(key: string, factory: () => THREE.Material): THREE.Material {
    const existing = this.materials.get(key);
    if (existing) return existing;
    const material = factory();
    this.materials.set(key, material);
    return material;
  }

  dispose(): void {
    for (const material of this.materials.values()) {
      material.dispose();
    }
    this.materials.clear();
  }
}
