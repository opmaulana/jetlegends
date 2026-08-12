import { MAX_DELTA_SECONDS } from "../utils/constants";

export class GameLoop {
  private animationFrame = 0;
  private lastTime = performance.now();
  private running = false;
  private readonly reportedErrors = new Set<string>();

  constructor(private readonly tick: (dt: number, elapsed: number, rawDt: number) => void) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    this.animationFrame = window.requestAnimationFrame(this.frame);
  }

  stop(): void {
    this.running = false;
    window.cancelAnimationFrame(this.animationFrame);
  }

  private readonly frame = (time: number): void => {
    if (!this.running) return;
    const rawDt = (time - this.lastTime) / 1000;
    const dt = Math.min(MAX_DELTA_SECONDS, rawDt);
    this.lastTime = time;
    try {
      this.tick(dt, time / 1000, rawDt);
    } catch (error) {
      // An exception thrown straight out of a rAF callback silently kills the
      // loop — the screen just freezes with no clue why. Log it (once per
      // distinct message, so a per-frame fault can't flood the console) and
      // keep scheduling frames so the game stays interactive.
      const message = error instanceof Error ? error.message : String(error);
      if (!this.reportedErrors.has(message)) {
        this.reportedErrors.add(message);
        console.error("[GameLoop] tick failed:", error);
        if (import.meta.env.DEV) {
          let diagnostic = document.querySelector<HTMLPreElement>("[data-jl-loop-error]");
          if (!diagnostic) {
            diagnostic = document.createElement("pre");
            diagnostic.dataset.jlLoopError = "true";
            diagnostic.hidden = true;
            document.body.appendChild(diagnostic);
          }
          diagnostic.textContent += `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`;
        }
      }
    }
    this.animationFrame = window.requestAnimationFrame(this.frame);
  };
}
