import { describe, expect, it } from "vitest";
import {
  NEUTRAL_LOOK,
  gradeDisplayLinear,
  lookFor,
  type Look
} from "../../src/game/postfx/LookGrade";

const clear = { overcast: 0, precipitation: 0 };

function values(look: Look): number[] {
  return [
    look.grade.saturation,
    look.grade.contrast,
    look.grade.purkinje,
    look.bloom.intensity,
    look.bloom.threshold
  ];
}

describe("look grade", () => {
  it("never steps as the sun moves or the weather changes", () => {
    for (let sun = -40; sun < 70; sun += 0.05) {
      const a = values(lookFor({ sunElevationDegrees: sun, ...clear }));
      const b = values(lookFor({ sunElevationDegrees: sun + 0.05, ...clear }));
      for (let index = 0; index < a.length; index += 1) {
        expect(Math.abs(a[index] - b[index])).toBeLessThan(0.01);
      }
    }
    for (let overcast = 0; overcast < 1; overcast += 0.01) {
      const a = values(lookFor({ sunElevationDegrees: 30, overcast, precipitation: overcast }));
      const b = values(
        lookFor({
          sunElevationDegrees: 30,
          overcast: overcast + 0.01,
          precipitation: overcast + 0.01
        })
      );
      for (let index = 0; index < a.length; index += 1) {
        expect(Math.abs(a[index] - b[index])).toBeLessThan(0.01);
      }
    }
  });

  it("shifts dark tones to rod vision only at night, and blooms lights more after dark", () => {
    const noon = lookFor({ sunElevationDegrees: 60, ...clear });
    const night = lookFor({ sunElevationDegrees: -30, ...clear });
    expect(noon.grade.purkinje).toBe(0);
    expect(night.grade.purkinje).toBeGreaterThan(0.5);
    expect(night.bloom.intensity).toBeGreaterThan(noon.bloom.intensity * 2);
    expect(night.bloom.threshold).toBeLessThan(noon.bloom.threshold);
  });

  it("warms the golden hour and flattens overcast and rain", () => {
    const noon = lookFor({ sunElevationDegrees: 60, ...clear });
    const golden = lookFor({ sunElevationDegrees: 3, ...clear });
    const overcast = lookFor({ sunElevationDegrees: 60, overcast: 1, precipitation: 0.8 });
    expect(golden.grade.saturation).toBeGreaterThan(noon.grade.saturation);
    expect(overcast.grade.saturation).toBeLessThan(noon.grade.saturation);
    expect(overcast.grade.contrast).toBeLessThan(noon.grade.contrast);
  });

  it("stays within a conservative range and is neutral at zero strength", () => {
    for (let sun = -60; sun <= 90; sun += 1) {
      for (const overcast of [0, 0.5, 1]) {
        const { grade, bloom } = lookFor({
          sunElevationDegrees: sun,
          overcast,
          precipitation: overcast
        });
        expect(grade.saturation).toBeGreaterThan(0.75);
        expect(grade.saturation).toBeLessThan(1.2);
        expect(grade.contrast).toBeGreaterThan(0.9);
        expect(grade.contrast).toBeLessThan(1.12);
        expect(bloom.intensity).toBeLessThan(0.25);
        const off = lookFor({
          sunElevationDegrees: sun,
          overcast,
          precipitation: overcast,
          strength: 0
        });
        expect(off.grade).toEqual(NEUTRAL_LOOK.grade);
        expect(off.bloom.intensity).toBe(0);
      }
    }
  });

  it("grades exactly as authored: identity when neutral, black and white fixed, lights keep colour", () => {
    const sample: [number, number, number] = [0.31, 0.12, 0.05];
    expect(gradeDisplayLinear(sample, NEUTRAL_LOOK.grade)).toEqual(sample);

    const night = lookFor({ sunElevationDegrees: -30, ...clear }).grade;
    const black = gradeDisplayLinear([0, 0, 0], night);
    const white = gradeDisplayLinear([1, 1, 1], night);
    for (const channel of black) expect(channel).toBeCloseTo(0, 6);
    for (const channel of white) expect(channel).toBeCloseTo(1, 4);

    // A dim moonlit field turns blue-grey; a bright sodium lamp keeps its warmth.
    const field = gradeDisplayLinear([0.02, 0.025, 0.012], night);
    expect(field[2]).toBeGreaterThan(field[0]);
    const lamp = gradeDisplayLinear([0.9, 0.55, 0.2], night);
    expect(lamp[0]).toBeGreaterThan(lamp[2] * 2);
  });
});
