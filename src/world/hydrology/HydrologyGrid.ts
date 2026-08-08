export interface HydrologyOptions {
  /** Ground width of a raster cell. Used for catchment area and channel width. */
  cellSizeM?: number;
  /** Smallest upstream catchment rendered as a channel. */
  channelThresholdKm2?: number;
  /** Minimum filled depression depth considered a lake. */
  minimumLakeDepthM?: number;
  /** Minimum nearby wet cells; rejects isolated DEM pits. */
  minimumLakeCells?: number;
}

export interface HydrologyResult {
  width: number;
  height: number;
  filled: Int16Array;
  /** Downstream cell index, or -1 at an outlet. */
  downstream: Int32Array;
  /** D8 direction 0..7, or -1 at an outlet. */
  directions: Int8Array;
  /** Number of upstream cells including the cell itself. */
  accumulation: Uint32Array;
  /** Interleaved RG8: R log catchment, G depth in quarter metres. */
  water: Uint8Array;
}

export type HydrologyPhase =
  | "flood"
  | "directions"
  | "indegree"
  | "sources"
  | "accumulation"
  | "water"
  | "done";

const DX = new Int8Array([1, 1, 0, -1, -1, -1, 0, 1]);
const DY = new Int8Array([0, 1, 1, 1, 0, -1, -1, -1]);

/**
 * Integer bucket queue for priority-flood.
 *
 * Terrarium is decoded into integer metres, so its finite key space lets this
 * queue replace a binary heap. Priority-flood is consequently linear in cells
 * plus elevation range; the Int16 memory choice is what makes this cheap.
 */
class BucketQueue {
  private readonly heads: Int32Array;
  private readonly next: Int32Array;
  private current = 0;
  private entries = 0;

  constructor(private readonly minimum: number, maximum: number, cells: number) {
    this.heads = new Int32Array(maximum - minimum + 1);
    this.heads.fill(-1);
    this.next = new Int32Array(cells);
    this.next.fill(-1);
  }

  push(index: number, elevation: number): void {
    const bucket = elevation - this.minimum;
    this.next[index] = this.heads[bucket];
    this.heads[bucket] = index;
    if (bucket < this.current) this.current = bucket;
    this.entries += 1;
  }

  pop(): number {
    if (this.entries === 0) return -1;
    while (this.current < this.heads.length && this.heads[this.current] === -1) this.current += 1;
    if (this.current >= this.heads.length) return -1;
    const index = this.heads[this.current];
    this.heads[this.current] = this.next[index];
    this.next[index] = -1;
    this.entries -= 1;
    return index;
  }
}

/** Dependency-free, cooperatively sliced priority-flood -> D8 -> water solver. */
export class HydrologyGridSolver {
  readonly filled: Int16Array;
  readonly downstream: Int32Array;
  readonly directions: Int8Array;
  readonly accumulation: Uint32Array;
  readonly water: Uint8Array;
  phase: HydrologyPhase = "flood";

  private readonly visited: Uint8Array;
  private readonly indegree: Uint8Array;
  private readonly queue: Int32Array;
  private queueHead = 0;
  private queueTail = 0;
  private cursor = 0;
  private readonly buckets: BucketQueue;
  private readonly cellSizeM: number;
  private readonly channelThresholdKm2: number;
  private readonly minimumLakeDepthM: number;
  private readonly minimumLakeCells: number;

  constructor(
    readonly elevations: Int16Array,
    readonly width: number,
    readonly height: number,
    options: HydrologyOptions = {}
  ) {
    if (width < 2 || height < 2 || elevations.length !== width * height) {
      throw new Error("Hydrology grid dimensions do not match its elevation raster");
    }
    this.cellSizeM = options.cellSizeM ?? 30;
    this.channelThresholdKm2 = options.channelThresholdKm2 ?? 1.5;
    this.minimumLakeDepthM = options.minimumLakeDepthM ?? 2;
    this.minimumLakeCells = options.minimumLakeCells ?? 6;

    this.filled = new Int16Array(elevations);
    this.downstream = new Int32Array(elevations.length);
    this.downstream.fill(-2);
    this.directions = new Int8Array(elevations.length);
    this.directions.fill(-1);
    this.accumulation = new Uint32Array(elevations.length);
    this.accumulation.fill(1);
    this.water = new Uint8Array(elevations.length * 2);
    this.visited = new Uint8Array(elevations.length);
    this.indegree = new Uint8Array(elevations.length);
    this.queue = new Int32Array(elevations.length);

    let minimum = 32_767;
    let maximum = -32_768;
    for (const elevation of elevations) {
      if (elevation < minimum) minimum = elevation;
      if (elevation > maximum) maximum = elevation;
    }
    this.buckets = new BucketQueue(minimum, maximum, elevations.length);
    this.seedBoundary();
  }

  /** Advance at most `maxCells` primary cell operations. */
  step(maxCells = 10_000): { phase: HydrologyPhase; operations: number; done: boolean } {
    let operations = 0;
    while (operations < maxCells && this.phase !== "done") {
      if (this.phase === "flood") {
        const index = this.buckets.pop();
        if (index === -1) {
          this.phase = "directions";
          this.cursor = 0;
          continue;
        }
        this.visitFloodNeighbours(index);
        operations += 1;
      } else if (this.phase === "directions") {
        if (this.cursor >= this.elevations.length) {
          this.phase = "indegree";
          this.cursor = 0;
          continue;
        }
        this.chooseDirection(this.cursor);
        this.cursor += 1;
        operations += 1;
      } else if (this.phase === "indegree") {
        if (this.cursor >= this.elevations.length) {
          this.phase = "sources";
          this.cursor = 0;
          continue;
        }
        const target = this.downstream[this.cursor];
        if (target >= 0) this.indegree[target] += 1;
        this.cursor += 1;
        operations += 1;
      } else if (this.phase === "sources") {
        if (this.cursor >= this.elevations.length) {
          this.phase = "accumulation";
          continue;
        }
        if (this.indegree[this.cursor] === 0) this.queue[this.queueTail++] = this.cursor;
        this.cursor += 1;
        operations += 1;
      } else if (this.phase === "accumulation") {
        if (this.queueHead >= this.queueTail) {
          this.phase = "water";
          this.cursor = 0;
          continue;
        }
        const index = this.queue[this.queueHead++];
        const target = this.downstream[index];
        if (target >= 0) {
          this.accumulation[target] += this.accumulation[index];
          this.indegree[target] -= 1;
          if (this.indegree[target] === 0) this.queue[this.queueTail++] = target;
        }
        operations += 1;
      } else if (this.phase === "water") {
        if (this.cursor >= this.elevations.length) {
          this.phase = "done";
          continue;
        }
        this.rasterizeWater(this.cursor);
        this.cursor += 1;
        operations += 1;
      }
    }
    return { phase: this.phase, operations, done: this.phase === "done" };
  }

  result(): HydrologyResult {
    if (this.phase !== "done") throw new Error("Hydrology result requested before solver completed");
    return {
      width: this.width,
      height: this.height,
      filled: this.filled,
      downstream: this.downstream,
      directions: this.directions,
      accumulation: this.accumulation,
      water: this.water
    };
  }

  private seedBoundary(): void {
    const add = (index: number) => {
      if (this.visited[index]) return;
      this.visited[index] = 1;
      this.downstream[index] = -1;
      this.buckets.push(index, this.filled[index]);
    };
    for (let x = 0; x < this.width; x += 1) {
      add(x);
      add((this.height - 1) * this.width + x);
    }
    for (let y = 1; y < this.height - 1; y += 1) {
      add(y * this.width);
      add(y * this.width + this.width - 1);
    }
  }

  private visitFloodNeighbours(index: number): void {
    const x = index % this.width;
    const y = Math.floor(index / this.width);
    for (let direction = 0; direction < 8; direction += 1) {
      const nx = x + DX[direction];
      const ny = y + DY[direction];
      if (nx < 0 || nx >= this.width || ny < 0 || ny >= this.height) continue;
      const neighbour = ny * this.width + nx;
      if (this.visited[neighbour]) continue;
      this.visited[neighbour] = 1;
      const raised = Math.max(this.elevations[neighbour], this.filled[index]);
      this.filled[neighbour] = raised;
      // Flood parent is an acyclic escape route across filled flats.
      this.downstream[neighbour] = index;
      this.buckets.push(neighbour, raised);
    }
  }

  private chooseDirection(index: number): void {
    const x = index % this.width;
    const y = Math.floor(index / this.width);
    if (x === 0 || y === 0 || x === this.width - 1 || y === this.height - 1) return;
    let best = -1;
    let bestDrop = 0;
    for (let direction = 0; direction < 8; direction += 1) {
      const target = (y + DY[direction]) * this.width + x + DX[direction];
      const distance = direction % 2 === 0 ? 1 : Math.SQRT2;
      const drop = (this.filled[index] - this.filled[target]) / distance;
      if (drop > bestDrop) {
        bestDrop = drop;
        best = target;
      }
    }
    if (best >= 0) this.downstream[index] = best;
    const target = this.downstream[index];
    if (target < 0) return;
    const tx = target % this.width;
    const ty = Math.floor(target / this.width);
    for (let direction = 0; direction < 8; direction += 1) {
      if (x + DX[direction] === tx && y + DY[direction] === ty) {
        this.directions[index] = direction;
        return;
      }
    }
  }

  private rasterizeWater(index: number): void {
    const catchmentKm2 = (this.accumulation[index] * this.cellSizeM * this.cellSizeM) / 1_000_000;
    if (catchmentKm2 >= this.channelThresholdKm2) {
      const encodedArea = Math.min(255, Math.round((Math.log2(catchmentKm2 + 1) / 20) * 255));
      const widthM = 4 * Math.sqrt(catchmentKm2);
      const radius = Math.min(64, Math.max(0, Math.ceil(widthM / (2 * this.cellSizeM))));
      const x = index % this.width;
      const y = Math.floor(index / this.width);
      const stage = Math.max(0.5, Math.min(8, 0.35 + Math.sqrt(widthM) * 0.12));
      for (let oy = -radius; oy <= radius; oy += 1) {
        for (let ox = -radius; ox <= radius; ox += 1) {
          if (ox * ox + oy * oy > radius * radius) continue;
          const nx = x + ox;
          const ny = y + oy;
          if (nx < 0 || nx >= this.width || ny < 0 || ny >= this.height) continue;
          const target = ny * this.width + nx;
          // Local flood-to-stage respects DEM banks: gorges stay narrow while
          // low floodplains accept the hydraulic-geometry width.
          if (this.elevations[target] > this.filled[index] + stage) continue;
          this.water[target * 2] = Math.max(this.water[target * 2], encodedArea);
          this.water[target * 2 + 1] = Math.max(
            this.water[target * 2 + 1],
            Math.min(255, Math.round(stage * 4))
          );
        }
      }
    }

    const depth = this.filled[index] - this.elevations[index];
    if (depth < this.minimumLakeDepthM || !this.hasLakeSupport(index)) return;
    this.water[index * 2 + 1] = Math.max(this.water[index * 2 + 1], Math.min(255, depth * 4));
  }

  private hasLakeSupport(index: number): boolean {
    const x = index % this.width;
    const y = Math.floor(index / this.width);
    let wet = 0;
    for (let oy = -2; oy <= 2; oy += 1) {
      for (let ox = -2; ox <= 2; ox += 1) {
        const nx = x + ox;
        const ny = y + oy;
        if (nx < 0 || nx >= this.width || ny < 0 || ny >= this.height) continue;
        const cell = ny * this.width + nx;
        if (this.filled[cell] - this.elevations[cell] >= this.minimumLakeDepthM) wet += 1;
      }
    }
    return wet >= this.minimumLakeCells;
  }
}

export function solveHydrology(
  elevations: Int16Array,
  width: number,
  height: number,
  options: HydrologyOptions = {}
): HydrologyResult {
  const solver = new HydrologyGridSolver(elevations, width, height, options);
  while (!solver.step(100_000).done) {
    // Synchronous wrapper for tests and offline use. Runtime uses sliced step().
  }
  return solver.result();
}
