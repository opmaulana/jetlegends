import * as THREE from "three";
import { Water } from "three/examples/jsm/objects/Water.js";
import type { QualityPreset } from "../game/store";

/** Side length of the water plane. Must exceed the camera's far distance. */
const OCEAN_EXTENT = 60000;

function clamp255(value: number): number {
  return Math.max(0, Math.min(255, value));
}

/**
 * Two-tier ocean renderer:
 *  - high/ultra/medium: three's GPU `Water` shader with real-time sky
 *    reflections, sun specular, and refraction. This is the same shader used
 *    by AAA water showcases and reads the procedural Sky via its normal map
 *    + sun direction uniforms.
 *  - low: a lightweight vertex-displaced MeshStandardMaterial plane (the
 *    previous implementation) so low-end devices keep their frame rate.
 *
 * Both expose the same `mesh`/`update` contract so the World never branches.
 */
export class OceanSystem {
  readonly mesh: THREE.Mesh;
  readonly normalTexture: THREE.Texture;
  private readonly water: Water | null;
  private readonly simpleMaterial: THREE.MeshStandardMaterial | null;
  private readonly simpleGeometry: THREE.PlaneGeometry | null;
  private quality: QualityPreset;

  constructor(quality: QualityPreset = "high") {
    this.quality = quality;
    this.normalTexture = this.buildNormalTexture();
    const useShader = quality !== "low";

    if (useShader) {
      // The world streams endlessly and the camera sees 30 km, so the water
      // plane has to reach the horizon from wherever the player is. It is flat,
      // so a coarse subdivision is plenty — all the detail is in the shader.
      this.water = new Water(
        new THREE.PlaneGeometry(OCEAN_EXTENT, OCEAN_EXTENT, 32, 32),
        {
          textureWidth: 1024,
          textureHeight: 1024,
          waterNormals: this.normalTexture,
          sunDirection: new THREE.Vector3(-0.5, 0.7, 0.3),
          sunColor: 0xffffff,
          waterColor: 0x0d2f45,
          distortionScale: 1.4,
          fog: true
        }
      );
      this.water.rotation.x = -Math.PI / 2;
      this.water.position.set(0, 0, 0);
      // Tile the normal map densely. The plane is 60 km across, so a low repeat
      // count stretches each ripple to hundreds of metres — the source of the
      // diagonal banding the water used to show from altitude.
      this.water.material.uniforms.size.value = 240;
      // `Water` extends Mesh, so it satisfies the readonly mesh contract.
      this.mesh = this.water as unknown as THREE.Mesh;
      this.simpleMaterial = null;
      this.simpleGeometry = null;
    } else {
      // Low-quality fallback: the original vertex-sine ocean.
      this.simpleMaterial = new THREE.MeshStandardMaterial({
        color: 0x124765,
        roughness: 0.15,
        metalness: 0.12,
        transparent: true,
        opacity: 0.82
      });
      this.simpleGeometry = new THREE.PlaneGeometry(OCEAN_EXTENT, OCEAN_EXTENT, 64, 64);
      this.mesh = new THREE.Mesh(this.simpleGeometry, this.simpleMaterial);
      this.mesh.name = "academy-ocean";
      this.mesh.rotation.x = -Math.PI / 2;
      this.mesh.position.set(0, -4, 0);
      this.mesh.receiveShadow = true;
      this.water = null;
    }
  }

  /**
   * Generate a soft ripple normal map procedurally so we ship no asset files.
   * A small canvas of layered sin/noise bumps tiled seamlessly.
   */
  private buildNormalTexture(): THREE.Texture {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;
    const img = ctx.createImageData(size, size);
    // Base flat normal (128,128,255)
    for (let i = 0; i < size * size; i++) {
      img.data[i * 4] = 128;
      img.data[i * 4 + 1] = 128;
      img.data[i * 4 + 2] = 255;
      img.data[i * 4 + 3] = 255;
    }
    // Layered, seamlessly-tiling ripples. Each octave uses an integer number of
    // periods across the texture so the tile edges match exactly; summing
    // several octaves at different angles avoids the regular cross-hatch that a
    // couple of raw sine waves produce (which read on screen as a checkerboard).
    // The high-frequency octaves matter most. With only the coarse ones the
    // ripples were hundreds of metres across on the finished plane and read as
    // diagonal stripes rather than water.
    const octaves = [
      { fx: 3, fy: 2, amp: 0.55, phase: 0.0 },
      { fx: -2, fy: 5, amp: 0.4, phase: 1.7 },
      { fx: 7, fy: 3, amp: 0.35, phase: 3.1 },
      { fx: 4, fy: -9, amp: 0.3, phase: 0.6 },
      { fx: 13, fy: 6, amp: 0.24, phase: 2.4 },
      { fx: -17, fy: 11, amp: 0.18, phase: 1.1 },
      { fx: 23, fy: -14, amp: 0.13, phase: 4.2 },
      { fx: -29, fy: 19, amp: 0.09, phase: 5.5 },
      { fx: 37, fy: 26, amp: 0.06, phase: 2.9 }
    ];

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x / size) * Math.PI * 2;
        const v = (y / size) * Math.PI * 2;

        // Height field and its analytic derivatives, which give the normal.
        let dhdu = 0;
        let dhdv = 0;
        for (const octave of octaves) {
          const angle = octave.fx * u + octave.fy * v + octave.phase;
          const cos = Math.cos(angle) * octave.amp;
          dhdu += cos * octave.fx;
          dhdv += cos * octave.fy;
        }

        const idx = (y * size + x) * 4;
        img.data[idx] = clamp255(128 - dhdu * 9);
        img.data[idx + 1] = clamp255(128 - dhdv * 9);
        img.data[idx + 2] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    return tex;
  }

  /**
   * Drive water animation. The shader path animates its own time uniform; the
   * fallback recomputes vertex waves. `sunDirection` lets the sun specular
   * track the day/night cycle.
   */
  update(elapsed: number, sunDirection?: THREE.Vector3): void {
    if (this.water) {
      this.water.material.uniforms.time.value = elapsed * 0.6;
      if (sunDirection) {
        (this.water.material.uniforms.sunDirection.value as THREE.Vector3).copy(sunDirection);
      }
      return;
    }
    if (!this.simpleGeometry || !this.simpleMaterial) return;
    const posAttr = this.simpleGeometry.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vy = posAttr.getY(i);
      const w1 = Math.sin(vx * 0.012 + elapsed * 1.4) * 1.5;
      const w2 = Math.cos(vy * 0.015 + elapsed * 1.1) * 1.5;
      const w3 = Math.sin((vx + vy) * 0.008 + elapsed * 0.7) * 1.0;
      posAttr.setZ(i, w1 + w2 + w3);
    }
    posAttr.needsUpdate = true;
    this.simpleGeometry.computeVertexNormals();
    this.simpleMaterial.color.setHex(0x124765);
    this.simpleMaterial.color.offsetHSL(0, 0, Math.sin(elapsed * 0.15) * 0.001);
  }

  /**
   * Fade the finite local wave sheet into the Sentinel-covered globe at cruise
   * altitude. Keeping a tangent plane into orbital views produces a visible
   * square and false coastlines; the globe imagery and DEM hydrology own that
   * scale instead.
   */
  setViewAltitude(altitudeMSL: number): void {
    const localWater = 1 - THREE.MathUtils.smoothstep(altitudeMSL, 8_000, 18_000);
    this.mesh.visible = localWater > 0.01;
    if (this.water?.material.uniforms.alpha) {
      this.water.material.uniforms.alpha.value = localWater;
      this.water.material.transparent = true;
    }
    if (this.simpleMaterial) this.simpleMaterial.opacity = 0.82 * localWater;
  }

  /** Update the tunable portion of the active water path at runtime. */
  applyPreset(quality: QualityPreset): void {
    this.quality = quality;
    if (this.water) {
      this.water.material.uniforms.distortionScale.value = quality === "medium" ? 1.0 : 1.4;
    }
    if (this.simpleMaterial) {
      this.simpleMaterial.opacity = quality === "low" ? 0.78 : 0.84;
    }
  }

  dispose(): void {
    this.water?.geometry.dispose();
    (this.water?.material as THREE.Material | undefined)?.dispose();
    this.simpleGeometry?.dispose();
    this.simpleMaterial?.dispose();
    this.normalTexture.dispose();
  }
}
