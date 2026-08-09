import { describe, expect, it } from "vitest";
import { WeatherDirector } from "../../src/world/weather/WeatherDirector";

const DT = 1 / 60;

/** Deterministic PRNG so a failure is always reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

describe("WeatherDirector", () => {
  it("keeps wind finite and bounded over a long session", () => {
    const director = new WeatherDirector("fair", seededRandom(12345));

    // Twenty minutes of simulated flight with one stable observation.
    for (let i = 0; i < 60 * 60 * 20; i += 1) {
      director.update(DT);

      // This is the regression: wind used to be computed by multiplying its own
      // previous value, so it compounded roughly 1.8x per frame and reached
      // float max in about two seconds — taking airspeed, attitude and position
      // to Infinity/NaN with it.
      expect(Number.isFinite(director.current.windSpeed)).toBe(true);
      expect(Number.isFinite(director.current.windDirection)).toBe(true);
      expect(director.current.windSpeed).toBeGreaterThanOrEqual(0);
      expect(director.current.windSpeed).toBeLessThan(70);
    }
  });

  it("keeps every weather field finite", () => {
    const director = new WeatherDirector("storm", seededRandom(999));
    for (let i = 0; i < 60 * 60 * 5; i += 1) director.update(DT);

    for (const [key, value] of Object.entries(director.current)) {
      expect(Number.isFinite(value), `${key} should be finite`).toBe(true);
    }
  });

  it("does not invent a random wind when no observation changes", () => {
    const director = new WeatherDirector("cloudy", seededRandom(7));
    for (let i = 0; i < 60 * 120; i += 1) {
      director.update(DT);
    }
    expect(director.current.windSpeed).toBe(14);
    expect(director.current.windDirection).toBe(3.1);
  });

  it("smoothly adopts a real observation", () => {
    const director = new WeatherDirector("clear", seededRandom(2));
    director.setObservation({
      label: "Live · Overcast",
      cloudiness: 0.9,
      rainIntensity: 0.2,
      fogDensity: 0.0001,
      turbidity: 8,
      windSpeed: 12,
      windDirection: 1.2,
      windGust: 18,
      lightning: 0,
      turbulence: 0.3
    });
    for (let i = 0; i < 60 * 13; i += 1) director.update(DT);
    expect(director.label).toBe("Live · Overcast");
    expect(director.current.cloudiness).toBeCloseTo(0.9, 4);
    expect(director.current.windDirection).toBeCloseTo(1.2, 4);
  });

  it("reports a readable wind label", () => {
    const director = new WeatherDirector("fair", seededRandom(3));
    director.update(DT);
    expect(director.windLabel).toMatch(/^\d{3}° \/ \d+ kt$/);
  });
});
