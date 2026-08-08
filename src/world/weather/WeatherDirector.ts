import * as THREE from "three";
import { blendWeather, type WeatherPreset, type WeatherSample } from "./WeatherTypes";

/**
 * The weather presets the world moves between. Values are deliberately gentle
 * at the calm end — Zen Flight spends most of its time in `clear`/`fair`, and
 * storms are an occasional bit of drama rather than the norm.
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

/** How likely each preset is to be chosen next, keyed by id. */
const PRESET_WEIGHTS: Record<string, number> = {
  clear: 4,
  fair: 4,
  cloudy: 2.5,
  mist: 1.2,
  rain: 1.5,
  storm: 0.7
};

/**
 * Drives the weather as a slow crossfade between presets. Nothing in the game
 * reads the preset list directly — they all read `current`, which is a fully
 * blended `WeatherSample`. That keeps transitions continuous everywhere at once
 * (light, fog, rain density, wind, cloud cover) with no popping.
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
  /** Seconds left before the next change is picked. */
  private holdTimer = 60;
  private lightningTimer = 0;
  /** Slowly wandering prevailing wind, independent of the weather preset. */
  private prevailingDirection: number;
  private prevailingTarget: number;
  private prevailingStrength = 1;
  private prevailingTimer = 0;
  /** Gust state: a fast oscillation layered on top of the steady wind. */
  private gustPhase = 0;
  private readonly random: () => number;

  /** Fired when a lightning bolt strikes; power is 0..1. */
  onLightning: ((power: number) => void) | null = null;

  constructor(startId = "fair", random: () => number = Math.random) {
    this.random = random;
    const start = WEATHER_PRESETS.find((preset) => preset.id === startId) ?? WEATHER_PRESETS[0];
    this.from = start;
    this.to = start;
    this.base = { ...start };
    this.current = { ...start };
    // The world starts with a random prevailing wind, so no two flights drift
    // the same way.
    this.prevailingDirection = random() * Math.PI * 2;
    this.prevailingTarget = this.prevailingDirection;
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
    this.holdTimer = 90;
    this.base = { ...preset };
    this.current = { ...preset };
  }

  update(dt: number): void {
    if (this.transition < 1) {
      this.transition = Math.min(1, this.transition + dt / this.transitionDuration);
      // Smoothstep the crossfade so weather eases in and out rather than
      // ramping linearly into place.
      const eased = this.transition * this.transition * (3 - 2 * this.transition);
      this.base = blendWeather(this.from, this.to, eased);
    } else {
      this.holdTimer -= dt;
      if (this.holdTimer <= 0) this.beginTransition();
    }

    // `current` is rebuilt from the pure preset blend every frame. It must never
    // be fed back into itself: the wind used to be computed as
    // `current.windSpeed *= strength * gust`, which compounds ~1.8x per frame
    // and reaches float max in about two seconds. Infinite wind then produced
    // infinite airspeed and NaN attitude, position and terrain coordinates.
    this.current = { ...this.base };

    this.updateLightning(dt);
    this.updatePrevailingWind(dt);
  }

  /**
   * The world has its own wind, separate from the weather preset's.
   *
   * It wanders slowly toward a new heading every minute or so and carries a
   * gust component, so the aircraft is always being pushed by something that
   * outlives the current weather. Flying a heading means crabbing into it, and
   * landings have a crosswind to allow for.
   */
  private updatePrevailingWind(dt: number): void {
    this.prevailingTimer -= dt;
    if (this.prevailingTimer <= 0) {
      this.prevailingTimer = 45 + this.random() * 90;
      this.prevailingTarget = this.random() * Math.PI * 2;
      this.prevailingStrength = 0.5 + this.random() * 1.3;
    }

    // Ease toward the new heading the short way round.
    const twoPi = Math.PI * 2;
    let delta = (this.prevailingTarget - this.prevailingDirection) % twoPi;
    if (delta > Math.PI) delta -= twoPi;
    if (delta < -Math.PI) delta += twoPi;
    this.prevailingDirection += delta * Math.min(1, 0.08 * dt);

    // Gusts: two incommensurate sine waves so the pattern never repeats
    // obviously.
    this.gustPhase += dt;
    const gust =
      Math.sin(this.gustPhase * 0.37) * 0.6 + Math.sin(this.gustPhase * 1.13 + 2.1) * 0.4;

    this.current.windDirection = this.prevailingDirection;
    // Derived from the preset's base wind, not from last frame's value, and
    // hard-capped so no combination of gust and strength can run away.
    const windSpeed = this.base.windSpeed * this.prevailingStrength * (1 + gust * 0.35);
    this.current.windSpeed = THREE.MathUtils.clamp(
      Number.isFinite(windSpeed) ? windSpeed : 0,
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

  private beginTransition(): void {
    this.from = this.to;
    this.to = this.pickNext();
    this.transition = 0;
    // Bigger swings in cloud cover get longer crossfades so a jump from clear
    // sky to thunderstorm still feels like weather rolling in.
    const delta = Math.abs(this.to.cloudiness - this.from.cloudiness);
    this.transitionDuration = 30 + delta * 70;
    this.holdTimer = 55 + this.random() * 90;
  }

  private pickNext(): WeatherPreset {
    const candidates = WEATHER_PRESETS.filter((preset) => preset.id !== this.from.id);
    const total = candidates.reduce((sum, preset) => sum + (PRESET_WEIGHTS[preset.id] ?? 1), 0);
    let roll = this.random() * total;
    for (const preset of candidates) {
      roll -= PRESET_WEIGHTS[preset.id] ?? 1;
      if (roll <= 0) return preset;
    }
    return candidates[candidates.length - 1];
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
