import type { GameSettings, QualityPreset } from "./store";

/** Rolling FPS counter used by the HUD and the quality presets. */
export class PerformanceManager {
  private frames = 0;
  private elapsed = 0;
  private fpsValue = 0;

  update(dt: number): number {
    this.frames += 1;
    this.elapsed += dt;
    if (this.elapsed >= 0.5) {
      this.fpsValue = Math.round(this.frames / this.elapsed);
      this.frames = 0;
      this.elapsed = 0;
    }
    return this.fpsValue;
  }

  get fps(): number {
    return this.fpsValue;
  }

  static settingsForPreset(preset: QualityPreset): Partial<GameSettings> {
    switch (preset) {
      case "low":
        return { pixelRatioCap: 1, shadows: false };
      case "medium":
        return { pixelRatioCap: 1.35, shadows: true };
      case "high":
        return { pixelRatioCap: 1.75, shadows: true };
      case "ultra":
      default:
        return { pixelRatioCap: 2, shadows: true };
    }
  }
}
