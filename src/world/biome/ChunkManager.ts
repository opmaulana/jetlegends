import * as THREE from "three";
import { BiomeSystem } from "./BiomeSystem";
import { getHeight } from "./heightField";
import { createTerrainMaterial } from "./TerrainMaterial";
import type { QualityPreset } from "../../game/store";

// ── Configuration ───────────────────────────────────────────────────────────
const CHUNK_SIZE = 2000; // metres per chunk side
// 96 rather than 128: chunk build cost scales with the square of this, and the
// triplanar detail shader supplies close-range surface detail that extra
// vertices were being spent on.
const CHUNK_VERTS = 96;
const VIEW_DIST_CHUNKS = 4; // chunks in each direction from player
/** Chunks built per frame. Bounded so streaming never stalls the frame. */
const BUILD_BUDGET_PER_FRAME = 1;
const SEA_LEVEL = 0;

/** Terrain accent colours blended in by slope and altitude. */
const ROCK = new THREE.Color(0x6d6559);
const SNOW = new THREE.Color(0xeef2f6);
const SAND = new THREE.Color(0xd8c9a3);

// ── Chunk ───────────────────────────────────────────────────────────────────
export interface TerrainChunk {
  key: string; // "cx_cz" unique identifier
  cx: number; // chunk x index
  cz: number; // chunk z index
  mesh: THREE.Mesh;
  trees: THREE.InstancedMesh | null;
  rocks: THREE.InstancedMesh | null;
  lastUsed: number; // frame number when last in view
}

/**
 * Builds and streams terrain chunks around the player. Each chunk is an
 * independently generated square of terrain mesh (and optional instanced
 * foliage/rocks) placed according to the biome system. Chunks enter and leave
 * a ring buffer as the player moves, giving the appearance of infinite terrain.
 */
export class ChunkManager {
  private chunks = new Map<string, TerrainChunk>();
  private readonly biomeSys: BiomeSystem;
  private readonly seed: number;
  private readonly quality: QualityPreset;
  private readonly scene: THREE.Scene;
  private frameCount = 0;
  /** Reused height grid, sized for one chunk. Avoids a per-chunk allocation. */
  private readonly heightScratch = new Float32Array((CHUNK_VERTS + 1) * (CHUNK_VERTS + 1));
  /** Shared geometries and materials, created once. */
  private chunkGeometry: THREE.PlaneGeometry | null = null;
  private treeGeometry: THREE.ConeGeometry | null = null;
  private treeMaterial: THREE.MeshStandardMaterial | null = null;
  private rockGeometry: THREE.DodecahedronGeometry | null = null;
  private rockMaterial: THREE.MeshStandardMaterial | null = null;

  constructor(scene: THREE.Scene, biomeSys: BiomeSystem, seed: number, quality: QualityPreset) {
    this.scene = scene;
    this.biomeSys = biomeSys;
    this.seed = seed;
    this.quality = quality;
    this.initSharedAssets();
  }

  private initSharedAssets(): void {
    // Chunk geometry: a subdivided plane.
    this.chunkGeometry = new THREE.PlaneGeometry(CHUNK_SIZE, CHUNK_SIZE, CHUNK_VERTS, CHUNK_VERTS);
    // Tree: simple cone for performance.
    this.treeGeometry = new THREE.ConeGeometry(6, 22, 5);
    this.treeMaterial = new THREE.MeshStandardMaterial({ color: 0x2d6b2d, roughness: 0.9 });
    // Rock: low-poly dodecahedron.
    this.rockGeometry = new THREE.DodecahedronGeometry(4, 0);
    this.rockMaterial = new THREE.MeshStandardMaterial({ color: 0x6b6b6b, roughness: 0.85 });
  }

  /**
   * Update the chunk ring around the player. Loads chunks that entered the
   * view radius and unloads those that left it. Returns the set of active
   * chunk keys for external queries.
   */
  update(playerX: number, playerZ: number, buildBudget = BUILD_BUDGET_PER_FRAME): Set<string> {
    this.frameCount++;
    const activeKeys = new Set<string>();

    // Determine the player's chunk index.
    const pcx = Math.floor(playerX / CHUNK_SIZE);
    const pcz = Math.floor(playerZ / CHUNK_SIZE);

    // Collect what the view ring needs, nearest first.
    const pending: Array<{ cx: number; cz: number; key: string; distance: number }> = [];
    for (let dx = -VIEW_DIST_CHUNKS; dx <= VIEW_DIST_CHUNKS; dx++) {
      for (let dz = -VIEW_DIST_CHUNKS; dz <= VIEW_DIST_CHUNKS; dz++) {
        const cx = pcx + dx;
        const cz = pcz + dz;
        const key = `${cx}_${cz}`;
        activeKeys.add(key);

        const existing = this.chunks.get(key);
        if (existing) {
          existing.lastUsed = this.frameCount;
        } else {
          pending.push({ cx, cz, key, distance: dx * dx + dz * dz });
        }
      }
    }

    // Building a chunk means tens of thousands of noise evaluations. Crossing a
    // chunk boundary needs up to nine of them at once, which was a visible
    // multi-hundred-millisecond stall. Build a bounded number per frame and let
    // the rest arrive over the following frames, closest first so the ground
    // under the player is always the first to appear.
    pending.sort((a, b) => a.distance - b.distance);
    for (const item of pending.slice(0, buildBudget)) {
      this.chunks.set(item.key, this.buildChunk(item.cx, item.cz));
    }

    // Unload chunks that fell outside the ring.
    const unloadBudget = 8; // max chunks to unload per frame (frame pacing).
    let unloaded = 0;
    for (const [key, chunk] of this.chunks) {
      if (!activeKeys.has(key) && unloaded < unloadBudget) {
        this.disposeChunk(chunk);
        this.chunks.delete(key);
        unloaded++;
      }
    }

    return activeKeys;
  }

  /** Build a single chunk: displace vertices, colour by biome, add flora. */
  private buildChunk(cx: number, cz: number): TerrainChunk {
    const key = `${cx}_${cz}`;
    const originX = cx * CHUNK_SIZE;
    const originZ = cz * CHUNK_SIZE;

    // Clone the shared geometry so vertex positions are independent per chunk.
    const geo = this.chunkGeometry!.clone();
    const posAttr = geo.attributes.position;
    const colors = new Float32Array(posAttr.count * 3);

    const color = new THREE.Color();

    // Sample the whole height grid up front, then read slopes back out of it.
    //
    // Computing slope with four extra `getHeight` calls per vertex meant five
    // multi-octave noise evaluations for every one of ~16 600 vertices — the
    // single most expensive thing in the game. Central differences taken from
    // neighbouring grid samples give the same result for free.
    const edge = CHUNK_VERTS + 1;
    const heights = this.heightScratch;
    for (let i = 0; i < posAttr.count; i++) {
      const wx = originX + posAttr.getX(i);
      const wz = originZ - posAttr.getY(i);
      heights[i] = getHeight(wx, wz, this.biomeSys, this.seed);
    }

    /** Grid spacing between adjacent vertices, in metres. */
    const spacing = CHUNK_SIZE / CHUNK_VERTS;

    for (let i = 0; i < posAttr.count; i++) {
      // PlaneGeometry local XY maps to world XZ (Y becomes -Z after rotation).
      const wx = originX + posAttr.getX(i);
      const wz = originZ - posAttr.getY(i);

      const height = heights[i];
      posAttr.setZ(i, height);

      const biome = this.biomeSys.sampleBiome(wx, wz);
      const biomeDef = this.biomeSys.getDef(biome);
      color.copy(biomeDef.groundColor);

      // Slope from central differences on the cached grid. Steep ground is bare
      // rock — without this every cliff and mesa renders as a flat slab of
      // biome colour, which is what made the terrain read as plasticine.
      const column = i % edge;
      const row = (i / edge) | 0;
      const left = heights[i - (column > 0 ? 1 : 0)];
      const right = heights[i + (column < edge - 1 ? 1 : 0)];
      const up = heights[i - (row > 0 ? edge : 0)];
      const down = heights[i + (row < edge - 1 ? edge : 0)];
      const slope = Math.hypot(right - left, down - up) / (2 * spacing);

      const rockAmount = THREE.MathUtils.smoothstep(slope, 0.35, 0.9);
      color.lerp(ROCK, rockAmount * 0.85);

      // Snow above the treeline, but only where it is flat enough to settle.
      const snowAmount =
        THREE.MathUtils.smoothstep(height, 620, 950) * (1 - THREE.MathUtils.smoothstep(slope, 0.5, 1.1));
      color.lerp(SNOW, snowAmount);

      // Sand along the shoreline.
      const shore = 1 - THREE.MathUtils.smoothstep(height, 2, 26);
      if (height > -6) color.lerp(SAND, shore * 0.8);

      // Break up large flat expanses with a little per-vertex variation so
      // fields aren't a single uniform sheet of green.
      const variation = 1 + (Math.sin(wx * 0.017) + Math.cos(wz * 0.013)) * 0.035;
      colors[i * 3] = color.r * variation;
      colors[i * 3 + 1] = color.g * variation;
      colors[i * 3 + 2] = color.b * variation;
    }

    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();

    const mat = createTerrainMaterial();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(originX, 0, originZ);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    mesh.name = `chunk_${key}`;

    this.scene.add(mesh);

    // Instanced flora based on biome.
    let trees: THREE.InstancedMesh | null = null;
    let rocks: THREE.InstancedMesh | null = null;

    const sampleBiome = this.biomeSys.sampleBiome(originX + CHUNK_SIZE / 2, originZ + CHUNK_SIZE / 2);
    const biomeDef = this.biomeSys.getDef(sampleBiome);

    if (biomeDef.floraDensity > 0.05) {
      const count = Math.floor(biomeDef.floraDensity * 260);
      trees = this.buildInstancedFlora(count, originX, originZ, biomeDef);
    }
    if (biomeDef.roughness > 0.4) {
      const count = Math.floor(biomeDef.roughness * 90);
      rocks = this.buildInstancedRocks(count, originX, originZ);
    }

    return { key, cx, cz, mesh, trees, rocks, lastUsed: this.frameCount };
  }

  /** Place instanced trees within the chunk. */
  private buildInstancedFlora(
    count: number,
    ox: number,
    oz: number,
    biomeDef: { groundColor: THREE.Color; floraDensity: number }
  ): THREE.InstancedMesh | null {
    if (count === 0) return null;
    const mesh = new THREE.InstancedMesh(this.treeGeometry!, this.treeMaterial!, count);
    const dummy = new THREE.Object3D();
    let placed = 0;
    for (let i = 0; i < count; i++) {
      const rx = ox + (Math.random() - 0.5) * CHUNK_SIZE;
      const rz = oz + (Math.random() - 0.5) * CHUNK_SIZE;
      if (this.biomeSys.isWater(rx, rz)) continue;
      const h = getHeight(rx, rz, this.biomeSys, this.seed);
      if (h < SEA_LEVEL + 5) continue;
      const scale = 0.6 + Math.random() * 0.8;
      dummy.position.set(rx, h + 10 * scale, rz);
      dummy.scale.set(scale, scale, scale);
      dummy.rotation.y = Math.random() * Math.PI * 2;
      dummy.updateMatrix();
      mesh.setMatrixAt(placed, dummy.matrix);
      // Tint the instance colour per biome.
      const c = biomeDef.groundColor.clone().multiplyScalar(0.55);
      mesh.setColorAt(placed, c);
      placed++;
    }
    if (placed === 0) return null;
    mesh.count = placed;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = true;
    this.scene.add(mesh);
    return mesh;
  }

  /** Place instanced rocks within the chunk. */
  private buildInstancedRocks(count: number, ox: number, oz: number): THREE.InstancedMesh | null {
    if (count === 0) return null;
    const mesh = new THREE.InstancedMesh(this.rockGeometry!, this.rockMaterial!, count);
    const dummy = new THREE.Object3D();
    let placed = 0;
    for (let i = 0; i < count; i++) {
      const rx = ox + (Math.random() - 0.5) * CHUNK_SIZE;
      const rz = oz + (Math.random() - 0.5) * CHUNK_SIZE;
      if (this.biomeSys.isWater(rx, rz)) continue;
      const h = getHeight(rx, rz, this.biomeSys, this.seed);
      if (h < SEA_LEVEL + 2) continue;
      const scale = 0.4 + Math.random() * 1.2;
      dummy.position.set(rx, h, rz);
      dummy.scale.set(scale, scale * 0.6, scale);
      dummy.rotation.set(Math.random(), Math.random(), Math.random());
      dummy.updateMatrix();
      mesh.setMatrixAt(placed, dummy.matrix);
      placed++;
    }
    if (placed === 0) return null;
    mesh.count = placed;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = true;
    this.scene.add(mesh);
    return mesh;
  }

  private disposeChunk(chunk: TerrainChunk): void {
    this.scene.remove(chunk.mesh);
    chunk.mesh.geometry.dispose();
    (chunk.mesh.material as THREE.Material).dispose();
    if (chunk.trees) {
      this.scene.remove(chunk.trees);
      chunk.trees.dispose();
    }
    if (chunk.rocks) {
      this.scene.remove(chunk.rocks);
      chunk.rocks.dispose();
    }
  }

  /** How many chunks are currently loaded. */
  get loadedChunks(): number {
    return this.chunks.size;
  }

  dispose(): void {
    for (const chunk of this.chunks.values()) {
      this.disposeChunk(chunk);
    }
    this.chunks.clear();
    this.chunkGeometry?.dispose();
    this.treeGeometry?.dispose();
    this.treeMaterial?.dispose();
    this.rockGeometry?.dispose();
    this.rockMaterial?.dispose();
  }
}
