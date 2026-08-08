import { mercatorGlobalPixel, mercatorMetersPerPixel } from "../GeoCoordinates";
import type { RealElevationProvider } from "../RealElevationProvider";
import { HydrologyGridSolver, type HydrologyResult } from "./HydrologyGrid";

export const HYDROLOGY_REGION_ZOOM = 10;
export const HYDROLOGY_DEM_ZOOM = 12;
export const HYDROLOGY_CORE_SIZE = 1024;
export const HYDROLOGY_HALO = 64;
export const HYDROLOGY_SOLVE_SIZE = HYDROLOGY_CORE_SIZE + HYDROLOGY_HALO * 2;

export interface HydrologyRegionId {
  zoom: typeof HYDROLOGY_REGION_ZOOM;
  x: number;
  y: number;
}

export interface HydrologyRegionData {
  id: HydrologyRegionId;
  width: number;
  height: number;
  elevations: Int16Array;
  filled: Int16Array;
  downstream: Int32Array;
  accumulation: Uint32Array;
  water: Uint8Array;
}

export type HydrologyRegionState = "idle" | "loading" | "solving" | "complete" | "failed";

export function hydrologyRegionKey(id: HydrologyRegionId): string {
  return `${id.zoom}/${id.x}/${id.y}`;
}

export function hydrologyRegionAt(latDeg: number, lonDeg: number): HydrologyRegionId {
  const { gx, gy } = mercatorGlobalPixel(latDeg, lonDeg, HYDROLOGY_REGION_ZOOM);
  const n = 1 << HYDROLOGY_REGION_ZOOM;
  return {
    zoom: HYDROLOGY_REGION_ZOOM,
    x: ((Math.floor(gx / 256) % n) + n) % n,
    y: Math.max(0, Math.min(n - 1, Math.floor(gy / 256)))
  };
}

/** Inverse Web-Mercator latitude at a fractional tile row. */
export function mercatorTileYToLatitude(tileY: number, zoom: number): number {
  const n = Math.PI - (2 * Math.PI * tileY) / Math.pow(2, zoom);
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}

/**
 * Fine-region loading plus a sliced solve. Network/decode is async; once every
 * row is copied, no DEM tile reference is retained by this state machine.
 */
export class HydrologyRegion {
  state: HydrologyRegionState = "idle";
  data: HydrologyRegionData | null = null;
  error: unknown = null;

  private loadPromise: Promise<void> | null = null;
  private scratch: Int16Array | null = null;
  private solver: HydrologyGridSolver | null = null;

  constructor(readonly id: HydrologyRegionId, private readonly provider: RealElevationProvider) {}

  start(): void {
    if (this.state !== "idle") return;
    this.state = "loading";
    this.loadPromise = this.loadDem()
      .then(() => {
        if (!this.scratch) throw new Error("Hydrology DEM scratch was not populated");
        const centreLat = mercatorTileYToLatitude(this.id.y + 0.5, HYDROLOGY_REGION_ZOOM);
        this.solver = new HydrologyGridSolver(
          this.scratch,
          HYDROLOGY_SOLVE_SIZE,
          HYDROLOGY_SOLVE_SIZE,
          { cellSizeM: mercatorMetersPerPixel(HYDROLOGY_DEM_ZOOM, centreLat) }
        );
        this.state = "solving";
      })
      .catch((error) => {
        this.error = error;
        this.state = "failed";
      });
  }

  /** Consume CPU for at most approximately `budgetMs`; returns true when complete. */
  update(budgetMs: number): boolean {
    if (this.state === "idle") this.start();
    if (this.state !== "solving" || !this.solver) return this.state === "complete";
    const start = performance.now();
    do {
      const progress = this.solver.step(2_048);
      if (progress.done) {
        this.data = this.cropCore(this.solver.result());
        this.scratch = null;
        this.solver = null;
        this.state = "complete";
        return true;
      }
    } while (performance.now() - start < budgetMs);
    return false;
  }

  get loading(): Promise<void> | null {
    return this.loadPromise;
  }

  private async loadDem(): Promise<void> {
    const n = 1 << HYDROLOGY_DEM_ZOOM;
    const baseX = this.id.x * 4;
    const baseY = this.id.y * 4;
    const tiles = new Map<string, Int16Array>();
    const requests: Promise<void>[] = [];
    for (let dy = -1; dy <= 4; dy += 1) {
      for (let dx = -1; dx <= 4; dx += 1) {
        const tx = ((baseX + dx) % n + n) % n;
        const ty = baseY + dy;
        if (ty < 0 || ty >= n) continue;
        const id = `${HYDROLOGY_DEM_ZOOM}/${tx}/${ty}`;
        requests.push(
          this.provider.copyMercatorTile(id).then((tile) => {
            if (tile) tiles.set(`${dx}/${dy}`, tile);
          })
        );
      }
    }
    await Promise.all(requests);
    if (tiles.size === 0) throw new Error(`No DEM available for hydrology region ${hydrologyRegionKey(this.id)}`);

    const output = new Int16Array(HYDROLOGY_SOLVE_SIZE * HYDROLOGY_SOLVE_SIZE);
    // The 6x6 tile block begins 256 px before the core. Cropping at 192 leaves
    // the requested 64-cell halo. Rows are copied with Int16Array.set rather
    // than a million calls through the bilinear point sampler.
    const cropStart = 256 - HYDROLOGY_HALO;
    for (let row = 0; row < HYDROLOGY_SOLVE_SIZE; row += 1) {
      const sourceY = cropStart + row;
      const tileDy = Math.floor(sourceY / 256) - 1;
      const localY = sourceY % 256;
      let outputX = 0;
      while (outputX < HYDROLOGY_SOLVE_SIZE) {
        const sourceX = cropStart + outputX;
        const tileDx = Math.floor(sourceX / 256) - 1;
        const localX = sourceX % 256;
        const count = Math.min(256 - localX, HYDROLOGY_SOLVE_SIZE - outputX);
        const tile = tiles.get(`${tileDx}/${tileDy}`);
        if (tile) {
          output.set(
            tile.subarray(localY * 256 + localX, localY * 256 + localX + count),
            row * HYDROLOGY_SOLVE_SIZE + outputX
          );
        } else if (outputX > 0) {
          output.fill(output[row * HYDROLOGY_SOLVE_SIZE + outputX - 1], row * HYDROLOGY_SOLVE_SIZE + outputX, row * HYDROLOGY_SOLVE_SIZE + outputX + count);
        }
        outputX += count;
      }
    }
    this.scratch = output;
  }

  private cropCore(result: HydrologyResult): HydrologyRegionData {
    const cells = HYDROLOGY_CORE_SIZE * HYDROLOGY_CORE_SIZE;
    const elevations = new Int16Array(cells);
    const filled = new Int16Array(cells);
    const downstream = new Int32Array(cells);
    downstream.fill(-1);
    const accumulation = new Uint32Array(cells);
    const water = new Uint8Array(cells * 2);
    for (let y = 0; y < HYDROLOGY_CORE_SIZE; y += 1) {
      const sourceRow = (y + HYDROLOGY_HALO) * HYDROLOGY_SOLVE_SIZE + HYDROLOGY_HALO;
      const targetRow = y * HYDROLOGY_CORE_SIZE;
      elevations.set(this.scratch!.subarray(sourceRow, sourceRow + HYDROLOGY_CORE_SIZE), targetRow);
      filled.set(result.filled.subarray(sourceRow, sourceRow + HYDROLOGY_CORE_SIZE), targetRow);
      accumulation.set(result.accumulation.subarray(sourceRow, sourceRow + HYDROLOGY_CORE_SIZE), targetRow);
      water.set(result.water.subarray(sourceRow * 2, (sourceRow + HYDROLOGY_CORE_SIZE) * 2), targetRow * 2);
      for (let x = 0; x < HYDROLOGY_CORE_SIZE; x += 1) {
        const source = sourceRow + x;
        const target = result.downstream[source];
        if (target < 0) continue;
        const targetY = Math.floor(target / HYDROLOGY_SOLVE_SIZE) - HYDROLOGY_HALO;
        const targetX = (target % HYDROLOGY_SOLVE_SIZE) - HYDROLOGY_HALO;
        if (targetX >= 0 && targetX < HYDROLOGY_CORE_SIZE && targetY >= 0 && targetY < HYDROLOGY_CORE_SIZE) {
          downstream[targetRow + x] = targetY * HYDROLOGY_CORE_SIZE + targetX;
        }
      }
    }
    return { id: this.id, width: HYDROLOGY_CORE_SIZE, height: HYDROLOGY_CORE_SIZE, elevations, filled, downstream, accumulation, water };
  }
}

export type SeamSide = "east-west" | "north-south";

/** Take the shared-edge maximum and propagate monotone flow downstream. */
export function reconcileSeam(a: HydrologyRegionData, b: HydrologyRegionData, side: SeamSide): void {
  const length = side === "east-west" ? Math.min(a.height, b.height) : Math.min(a.width, b.width);
  for (let offset = 0; offset < length; offset += 1) {
    const ai = side === "east-west" ? offset * a.width + a.width - 1 : (a.height - 1) * a.width + offset;
    const bi = side === "east-west" ? offset * b.width : offset;
    const accumulation = Math.max(a.accumulation[ai], b.accumulation[bi]);
    const area = Math.max(a.water[ai * 2], b.water[bi * 2]);
    const depth = Math.max(a.water[ai * 2 + 1], b.water[bi * 2 + 1]);
    a.accumulation[ai] = b.accumulation[bi] = accumulation;
    a.water[ai * 2] = b.water[bi * 2] = area;
    a.water[ai * 2 + 1] = b.water[bi * 2 + 1] = depth;
    propagateMonotone(a, ai);
    propagateMonotone(b, bi);
  }
}

function propagateMonotone(region: HydrologyRegionData, start: number): void {
  let current = start;
  let guard = 0;
  while (guard++ < region.accumulation.length) {
    const target = region.downstream[current];
    if (target < 0 || region.accumulation[target] >= region.accumulation[current]) return;
    region.accumulation[target] = region.accumulation[current];
    region.water[target * 2] = Math.max(region.water[target * 2], region.water[current * 2]);
    region.water[target * 2 + 1] = Math.max(region.water[target * 2 + 1], region.water[current * 2 + 1]);
    current = target;
  }
}
