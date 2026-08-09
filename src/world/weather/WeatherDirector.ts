import * as THREE from "three";
import { blendWeather, type WeatherPreset, type WeatherSample } from "./WeatherTypes";

/**
 * Manual weather choices and the stable startup fallback. Auto mode replaces
 * these values with real observations; it never chooses between them randomly.
 */
export const WEATHER_PRESETS: WeatherPreset[] = [
  {
    id: "clear",
    label: "Clear",
    cloudiness: 0.06,
    rainIntensity: 0,
    fogDensity: 0,
    turbidity: 2.6,
    windSpeed: 4,
    windDirection: 0.6,
    lightning: 0,
    turbulence: 0.05
  },
  {
    id: "fair",
    label: "Scattered Cloud",
    cloudiness: 0.3,
    rainIntensity: 0,
    fogDensity: 0.00004,
    turbidity: 4,
    windSpeed: 9,
    windDirection: 1.9,
    lightning: 0,
    turbulence: 0.15
  },
  {
    id: "cloudy",
    label: "Cloudy",
    cloudiness: 0.62,
    rainIntensity: 0,
    fogDensity: 0.00009,
    turbidity: 6.5,
    windSpeed: 14,
    windDirection: 3.1,
    lightning: 0,
    turbulence: 0.3
  },
  {
    id: "mist",
    label: "Sea Mist",
    cloudiness: 0.45,
    rainIntensity: 0,
    fogDensity: 0.00042,
    turbidity: 9,
    windSpeed: 3,
    windDirection: 4.4,
    lightning: 0,
    turbulence: 0.08
  },
  {
    id: "rain",
    label: "Rain",
    cloudiness: 0.82,
    rainIntensity: 0.55,
    fogDensity: 0.00022,
    turbidity: 9,
    windSpeed: 20,
    windDirection: 2.4,
    lightning: 0.05,
    turbulence: 0.45
  },
  {
    id: "storm",
    label: "Thunderstorm",
    cloudiness: 0.97,
    rainIntensity: 1,
    fogDensity: 0.00034,
    turbidity: 12,
    windSpeed: 32,
    windDirection: 5.2,
    lightning: 0.9,
    turbulence: 0.85
  }
];

/** Absolute ceiling on wind, m/s (~120 kt). A storm is dramatic, not fatal. */
const MAX_WIND_SPEED = 62;

function weatherValues(preset: WeatherPreset): WeatherSample {
  const sample = { ...preset } as Partial<WeatherPreset>;
  delete sample.id;
  delete sample.label;
  return sample as WeatherSample;
}

/**
 * Smooths observed or explicitly selected weather. Auto mode no longer picks
 * random presets: `setObservation` is the only way live conditions change.
 */
export class WeatherDirector {
  /** The blended weather every other system should read. */
  current: WeatherSample;

  /**
   * The pure preset blend, before wind is layered on. Kept separate so derived
   * values are always recomputed from a clean base rather than accumulated.
   */
  private base: WeatherSample;

  private from: WeatherPreset;
  private to: WeatherPreset;
  private transition = 1;
  /** Seconds the current crossfade takes. */
  private transitionDuration = 45;
  private lightningTimer = 0;
  /** Observed gust ceiling is animated without changing the prevailing data. */
  private gustPhase = 0;
  private readonly random: () => number;

  /** Fired when a lightning bolt strikes; power is 0..1. */
  onLightning: ((power: number) => void) | null = null;

  constructor(startId = "fair", random: () => number = Math.random) {
    this.random = random;
    const start = WEATHER_PRESETS.find((preset) => preset.id === startId) ?? WEATHER_PRESETS[0];
    this.from = start;
    this.to = start;
    this.base = weatherValues(start);
    this.current = weatherValues(start);
  }

  /** Human-readable name of the weather being moved toward. */
  get label(): string {
    return this.transition < 0.5 ? this.from.label : this.to.label;
  }

  /** Jump straight to a preset with no crossfade (used by the settings menu). */
  setPreset(id: string): void {
    const preset = WEATHER_PRESETS.find((item) => item.id === id);
    if (!preset) return;
    this.from = preset;
    this.to = preset;
    this.transition = 1;
    this.base = weatherValues(preset);
    this.current = weatherValues(preset);
  }

  /** Crossfade to the latest real model observation without visual popping. */
  setObservation(observation: WeatherSample & { label: string }): void {
    this.from = { id: "observed-from", label: this.label, ...this.current };
    this.to = { id: "observed", ...observation };
    this.transition = 0;
    this.transitionDuration = 12;
  }

  update(dt: number): void {
    if (this.transition < 1) {
      this.transition = Math.min(1, this.transition + dt / this.transitionDuration);
      // Smoothstep the crossfade so weather eases in and out rather than
      // ramping linearly into place.
      const eased = this.transition * this.transition * (3 - 2 * this.transition);
      this.base = blendWeather(this.from, this.to, eased);
    }

    // `current` is rebuilt from the pure preset blend every frame. It must never
    // be fed back into itself: the wind used to be computed as
    // `current.windSpeed *= strength * gust`, which compounds ~1.8x per frame
    // and reaches float max in about two seconds. Infinite wind then produced
    // infinite airspeed and NaN attitude, position and terrain coordinates.
    this.current = { ...this.base };

    this.applyObservedGust(dt);
    this.updateLightning(dt);
  }

  private applyObservedGust(dt: number): void {
    this.gustPhase += dt;
    const steady = this.current.windSpeed;
    const ceiling = Math.max(steady, this.current.windGust ?? steady);
    const pulse = Math.sin(this.gustPhase * 0.37) * 0.5 + 0.5;
    this.current.windSpeed = THREE.MathUtils.clamp(
      steady + (ceiling - steady) * pulse * 0.35,
      0,
      MAX_WIND_SPEED
    );
  }

  /** Human-readable wind, e.g. "270° / 18 kt". */
  get windLabel(): string {
    let degrees = (this.current.windDirection * 180) / Math.PI;
    degrees = ((degrees % 360) + 360) % 360;
    const knots = Math.round(this.current.windSpeed * 1.94384);
    return `${String(Math.round(degrees)).padStart(3, "0")}° / ${knots} kt`;
  }

  private updateLightning(dt: number): void {
    if (this.current.lightning <= 0.01) return;
    this.lightningTimer -= dt;
    if (this.lightningTimer > 0) return;
    // Strike rate scales with storm intensity: a light shower flickers rarely,
    // a full thunderstorm fires every couple of seconds.
    this.lightningTimer = THREE.MathUtils.lerp(14, 1.6, this.current.lightning) * (0.4 + this.random());
    this.onLightning?.(0.5 + this.random() * 0.5 * this.current.lightning);
  }
}
