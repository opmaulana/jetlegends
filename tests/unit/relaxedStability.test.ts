import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { airframeFor } from "../../src/aircraft/AeroModel";
import { aeroCoefficients, type ControlDeflection } from "../../src/aircraft/Aerodynamics";
import {
  DIRECT_SAS,
  NORMAL_SAS,
  StabilityAugmentation
} from "../../src/aircraft/control/StabilityAugmentation";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * The F-22's static stability, pinned by behaviour rather than by a coefficient.
 *
 * `cmAlpha` is a free variable here: what is being specified is how long an
 * unaugmented divergence takes to become a problem, because that — not the
 * number — is what the pilot experiences. Anyone retuning the airframe should
 * change the coefficient until these pass, not change these to match a
 * coefficient.
 *
 * The model below is the classic short-period approximation: alpha and pitch
 * rate, with the airframe's own `cmAlpha`, `cmQ` and lift-curve slope, at a
 * fixed flow condition and with the controls locked at neutral. It is
 * deliberately *not* the full 6-DOF — the point is to measure a property of the
 * airframe in isolation, with no flight control system, no gravity coupling and
 * nothing else that could mask or manufacture the divergence being measured.
 */

const raptor = getAircraftById("f-22-raptor");
const KNOTS = 1.94384;
/** ~10,000 ft, ISA. */
const DENSITY_10K = 0.9046;

interface Divergence {
  /** Seconds for the alpha excursion to reach a given magnitude, or Infinity. */
  reaches: (degrees: number) => number;
  /** Peak |alpha| seen over the run, degrees. */
  peakDegrees: number;
}

/**
 * Integrate the open-loop short period from a 1° disturbance.
 *
 * @param cmAlpha Overridden to sweep the coefficient; defaults to the airframe's.
 */
function openLoopShortPeriod(
  speedKt: number,
  density = DENSITY_10K,
  cmAlpha?: number
): Divergence {
  const airframe = airframeFor(raptor);
  const speed = speedKt / KNOTS;
  const dynamicPressure = 0.5 * density * speed * speed;
  const inertiaPitch = airframe.inertia.x;
  const stability = cmAlpha ?? airframe.cmAlpha;

  let alpha = THREE.MathUtils.degToRad(1);
  let pitchRate = 0;
  const dt = 1 / 480;
  const times = new Map<number, number>();
  const thresholds = [3, 5, 10, 20, 45];
  let peak = 0;

  for (let step = 0; step < 480 * 15; step++) {
    const time = step * dt;
    // Controls locked at neutral: no augmentation, no pilot, no trim.
    const cm =
      stability * alpha
      + airframe.cmQ * ((pitchRate * airframe.chord) / (2 * speed));
    const pitchAccel =
      (dynamicPressure * airframe.wingArea * airframe.chord * cm) / inertiaPitch;
    // Lift rising with alpha bends the flight path toward the nose, which is
    // what removes alpha again. Leaving this out overstates divergence badly —
    // it is the dominant stabilising term at this flow condition.
    const alphaRate =
      pitchRate
      - (dynamicPressure * airframe.wingArea * airframe.clAlpha * alpha)
      / (airframe.mass * speed);

    pitchRate += pitchAccel * dt;
    alpha += alphaRate * dt;

    const degrees = Math.abs(THREE.MathUtils.radToDeg(alpha));
    peak = Math.max(peak, degrees);
    for (const threshold of thresholds) {
      if (!times.has(threshold) && degrees >= threshold) times.set(threshold, time);
    }
  }

  return {
    reaches: (degrees: number) => times.get(degrees) ?? Infinity,
    peakDegrees: peak
  };
}

describe("relaxed static stability", () => {
  it("gives the F-22 a divergent airframe and everything else a stable one", () => {
    const airframe = airframeFor(raptor);
    expect(airframe.cmAlpha).toBeGreaterThan(0);
    expect(airframeFor(getAircraftById("f-14-tomcat")).cmAlpha).toBeLessThan(0);
  });

  it("diverges on the timescale a pilot can see building and still catch", () => {
    const run = openLoopShortPeriod(300);

    // Visible, but not before the player could plausibly react. An airframe that
    // has left the trimmed condition inside a second is not demanding, it is
    // just broken.
    expect(run.reaches(3)).toBeGreaterThan(1);
    expect(run.reaches(3)).toBeLessThan(4);

    // Two to five seconds in, correction is clearly required.
    expect(run.reaches(5)).toBeGreaterThan(2);
    expect(run.reaches(5)).toBeLessThan(5.5);

    // Five to nine seconds, a serious departure is under way.
    expect(run.reaches(20)).toBeGreaterThan(5);
    expect(run.reaches(20)).toBeLessThan(9);
  });

  it("does not somersault: no departure in the first second", () => {
    const run = openLoopShortPeriod(300);
    // Anything reaching a large alpha excursion this early is a numerical
    // artefact rather than a flight characteristic.
    expect(run.reaches(10)).toBeGreaterThan(2.5);
  });

  it("does not quietly right itself either", () => {
    // The failure mode on the other side: an airframe stable enough that Direct
    // Law can never expose anything, because the aeroplane recovers on its own
    // while the player watches.
    const run = openLoopShortPeriod(300);
    expect(run.peakDegrees).toBeGreaterThan(45);
  });

  it("makes neglect progressively more dangerous with dynamic pressure", () => {
    const slow = openLoopShortPeriod(150, 1.225);
    const fast = openLoopShortPeriod(600);

    // Low q: aerodynamic moments are small, and the divergence is slow enough to
    // be a nuisance rather than a departure.
    expect(slow.reaches(20)).toBeGreaterThan(fast.reaches(20) * 2);
    // High q: the same inattention is a departure in a handful of seconds.
    expect(fast.reaches(20)).toBeLessThan(5);
  });

  it("turns stabilising once the flow separates, so high alpha does not tumble", () => {
    const airframe = airframeFor(raptor);
    const neutral: ControlDeflection = {
      elevator: 0,
      aileron: 0,
      rudder: 0,
      airbrake: 0,
      flaps: 0,
      gearDown: false
    };
    // Below the stall the relaxed airframe amplifies alpha …
    const attached = aeroCoefficients(0.2, 0, 0, 0, 0, 0.5, airframe, neutral);
    expect(attached.cpitch).toBeGreaterThan(0);
    // … and deep post-stall the centre of pressure has walked aft, so it stops.
    const separated = aeroCoefficients(1.2, 0, 0, 0, 0, 0.3, airframe, neutral);
    expect(separated.cpitch).toBeLessThan(0);
  });
});

describe("stability augmentation", () => {
  const airframe = airframeFor(raptor);
  const sense = {
    alpha: 0.2,
    beta: 0.1,
    pitchRate: 0.3,
    rollRate: 0.5,
    yawRate: 0.2,
    airspeed: 200
  };

  it("synthesises the static stability the airframe does not have", () => {
    const sas = new StabilityAugmentation();
    const out = sas.compute(sense, airframe, NORMAL_SAS);
    // Nose-up alpha must produce nose-down correction, or it is not stabilising.
    expect(out.pitch).toBeLessThan(0);
  });

  it("restores the augmented aircraft to conventional static stability", () => {
    const sas = new StabilityAugmentation();
    // Isolate the stability term from the dampers.
    const still = { ...sense, pitchRate: 0, rollRate: 0, yawRate: 0, beta: 0 };
    const out = sas.compute(still, airframe, NORMAL_SAS);
    // The correction's contribution to Cm, added to the bare airframe's, should
    // land on the augmentation target.
    const effective = airframe.cmAlpha + (airframe.cmElevator * out.pitch) / still.alpha;
    expect(effective).toBeCloseTo(airframe.cmAlphaAugmented, 5);
  });

  it("leaves an already-stable airframe alone", () => {
    const tomcat = airframeFor(getAircraftById("f-14-tomcat"));
    const sas = new StabilityAugmentation();
    const out = sas.compute(
      { ...sense, pitchRate: 0, rollRate: 0, yawRate: 0, beta: 0 },
      tomcat,
      NORMAL_SAS
    );
    expect(out.pitch).toBeCloseTo(0, 6);
  });

  it("keeps substantially less authority in Direct than in Normal", () => {
    const sas = new StabilityAugmentation();
    const normal = { ...sas.compute(sense, airframe, NORMAL_SAS) };
    const direct = { ...sas.compute(sense, airframe, DIRECT_SAS) };

    for (const axis of ["pitch", "roll", "yaw"] as const) {
      // Same sign — Direct is still stabilising, just barely …
      expect(Math.sign(direct[axis])).toBe(Math.sign(normal[axis]));
      // … and meaningfully weaker on every axis.
      expect(Math.abs(direct[axis])).toBeLessThan(Math.abs(normal[axis]) * 0.5);
      expect(Math.abs(direct[axis])).toBeGreaterThan(0);
    }
  });

  it("cannot saturate a surface on its own", () => {
    const sas = new StabilityAugmentation();
    const extreme = {
      alpha: 1.4,
      beta: 0.9,
      pitchRate: 6,
      rollRate: 9,
      yawRate: 5,
      airspeed: 40
    };
    const out = sas.compute(extreme, airframe, NORMAL_SAS);
    for (const axis of ["pitch", "roll", "yaw"] as const) {
      expect(Number.isFinite(out[axis])).toBe(true);
      // The pilot keeps the majority of every axis, whatever the augmentation is
      // dealing with.
      expect(Math.abs(out[axis])).toBeLessThanOrEqual(0.6);
    }
  });

  it("stays finite at a standstill, where the 1/V terms would otherwise blow up", () => {
    const sas = new StabilityAugmentation();
    const out = sas.compute(
      { alpha: 0.1, beta: 0.1, pitchRate: 0.2, rollRate: 0.2, yawRate: 0.2, airspeed: 0 },
      airframe,
      NORMAL_SAS
    );
    expect(Number.isFinite(out.pitch)).toBe(true);
    expect(Number.isFinite(out.roll)).toBe(true);
    expect(Number.isFinite(out.yaw)).toBe(true);
  });
});
