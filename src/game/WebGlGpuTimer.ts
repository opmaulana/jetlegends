interface DisjointTimerQueryExtension {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

/**
 * Non-blocking GPU timer for one WebGL2 context.
 *
 * Results are deliberately consumed a later frame. Reading a timer query
 * synchronously would stall the CPU until the GPU caught up and turn the
 * profiler itself into part of the bottleneck it is trying to measure.
 */
export class WebGlGpuTimer {
  private readonly extension?: DisjointTimerQueryExtension;
  private pending?: WebGLQuery;
  private active?: WebGLQuery;
  private emaMs = Number.NaN;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.extension =
      (gl.getExtension("EXT_disjoint_timer_query_webgl2") as DisjointTimerQueryExtension | null) ??
      undefined;
  }

  begin(): void {
    this.poll();
    if (!this.extension || this.active || this.pending) return;
    const query = this.gl.createQuery();
    if (!query) return;
    this.gl.beginQuery(this.extension.TIME_ELAPSED_EXT, query);
    this.active = query;
  }

  end(): void {
    if (!this.extension || !this.active) return;
    this.gl.endQuery(this.extension.TIME_ELAPSED_EXT);
    this.pending = this.active;
    this.active = undefined;
  }

  get milliseconds(): number | null {
    this.poll();
    return Number.isFinite(this.emaMs) ? this.emaMs : null;
  }

  get supported(): boolean {
    return this.extension !== undefined;
  }

  destroy(): void {
    if (this.active) {
      this.gl.endQuery(this.extension!.TIME_ELAPSED_EXT);
      this.gl.deleteQuery(this.active);
      this.active = undefined;
    }
    if (this.pending) {
      this.gl.deleteQuery(this.pending);
      this.pending = undefined;
    }
  }

  private poll(): void {
    if (!this.extension || !this.pending) return;
    const available = this.gl.getQueryParameter(
      this.pending,
      this.gl.QUERY_RESULT_AVAILABLE
    ) as boolean;
    if (!available) return;
    const disjoint = this.gl.getParameter(this.extension.GPU_DISJOINT_EXT) as boolean;
    if (!disjoint) {
      const nanoseconds = this.gl.getQueryParameter(this.pending, this.gl.QUERY_RESULT) as number;
      const milliseconds = nanoseconds / 1_000_000;
      this.emaMs = Number.isFinite(this.emaMs)
        ? this.emaMs + (milliseconds - this.emaMs) * 0.12
        : milliseconds;
    }
    this.gl.deleteQuery(this.pending);
    this.pending = undefined;
  }
}
