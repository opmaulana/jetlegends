import * as THREE from "three";
import type { AircraftSpec } from "./AircraftData";
import { airframeFor } from "./AeroModel";
import { hasAircraftTag } from "./AircraftData";
import { createExhaustPort, type ExhaustPort } from "./ExhaustPort";

/**
 * Per-aircraft exhaust-port metadata, measured against the normalised model.
 *
 * ## Why a sidecar and not node lookup
 *
 * The obvious approach is to find the vent in the GLTF by node name. It does
 * not survive contact with real assets: the F-22 here comes from Sketchfab with
 * unhelpful node names, and a generic "the aftmost mesh is the nozzle" rule is
 * actively wrong on arbitrary aircraft, which contain tail hooks, doors,
 * fairings, tails and fuselage panels behind or around the engine. A rule that
 * silently picks the wrong mesh is worse than no rule.
 *
 * The resolution order the specification asks for is therefore:
 *
 * ```
 *   1  authored glTF markers / extras     — not available on a downloaded asset
 *   2  sidecar metadata (this file)       — what the F-22 uses
 *   3  geometry-assisted calibration tool — src/game/dev/ExhaustPortCalibrator
 *   4  generic airframe heuristic         — fallback, below
 * ```
 *
 * ## Provenance of the F-22 numbers, stated honestly
 *
 * The positions are the previously measured hardpoints, which the engine-visual
 * overrides record as having been taken from the loaded asset *after* it was
 * normalised to the 13.6 m span and recentred on the simulation CG. Those were
 * measured; they are not guesses.
 *
 * The **aperture** is new. It preserves the old `nozzleRadius`/`nozzleAspect`
 * pair exactly — mean half-dimension 0.42 m at 1.9:1 gives 1.10 × 0.58 m — which
 * is also close to the real F119's two-dimensional exit, so the two independent
 * routes agree.
 *
 * The **interior depth, insets and pivot** are engineering estimates from the
 * nozzle's real proportions, not measurements. They are the numbers most likely
 * to need a calibration pass, and the calibrator exists so that pass can be done
 * against the rendered vent by eye rather than by arithmetic. Until somebody has
 * flown the calibrator and looked straight up the nozzle, treat the alignment as
 * *close*, not as *verified*.
 */

/** Measured span the F-22 fractions were taken against. */
const F22_SPAN = 13.6;

/**
 * Half the lateral separation of the two F119 nozzles, metres.
 *
 * From the measured hardpoint fraction 0.054 × 13.6 m.
 */
const F22_NOZZLE_X = 0.054 * F22_SPAN;
const F22_NOZZLE_Y = -0.019 * F22_SPAN;
const F22_NOZZLE_Z = -0.454 * F22_SPAN;

/**
 * The F119's exit, metres.
 *
 * Reproduces the old radius/aspect pair exactly: (1.102 + 0.580) / 4 = 0.42,
 * and 1.102 / 0.580 = 1.9.
 */
const F22_APERTURE_WIDTH = 1.102;
const F22_APERTURE_HEIGHT = 0.58;

/**
 * How far the nozzle hinges forward of its exit, metres.
 *
 * A vectoring nozzle pivots at its own mechanical joint, so the exit stays
 * essentially seated in the vent while the jet swings through twenty degrees.
 */
const F22_PIVOT_AHEAD = 0.55;

function f22Ports(): ExhaustPort[] {
  return [-1, 1].map((side) =>
    createExhaustPort({
      id: side < 0 ? "f119-left" : "f119-right",
      position: new THREE.Vector3(side * F22_NOZZLE_X, F22_NOZZLE_Y, F22_NOZZLE_Z),
      // Both nozzles exhaust straight aft; the F-22's are not canted.
      orientation: new THREE.Quaternion(),
      width: F22_APERTURE_WIDTH,
      height: F22_APERTURE_HEIGHT,
      // The F119's exit is a flat slot with radiused corners, not a rectangle
      // and emphatically not a circle.
      apertureShape: "squircle",
      // Deep enough that looking straight astern shows duct rather than a lamp
      // sitting on the mouth.
      interiorDepth: 1.15,
      plumeInset: 0.1,
      glowInset: 0.06,
      heatOriginInset: 0.02,
      wakeOriginInset: -0.9,
      vectoring: {
        // Pitch-axis vectoring: the nozzle hinges about the wing axis.
        axis: new THREE.Vector3(1, 0, 0),
        pivot: new THREE.Vector3(
          side * F22_NOZZLE_X,
          F22_NOZZLE_Y,
          F22_NOZZLE_Z + F22_PIVOT_AHEAD
        ),
        // Matches `airframeFor().thrustVectorDegrees` for the F-22, so the
        // visible deflection and the moment the physics applies are the same
        // twenty degrees rather than two independently tuned numbers.
        maxDeflectionRad: THREE.MathUtils.degToRad(20)
      },
      // The Sketchfab F-22 already carries its nozzle exteriors. Drawing a
      // second ring and petal assembly over them is what produced synthetic
      // geometry floating outside the model.
      modelOwnsExteriorNozzle: true
    })
  );
}

/** Sidecar table. Aircraft absent from it fall through to the heuristic. */
const PORT_SIDECARS: Record<string, () => ExhaustPort[]> = {
  "f-22-raptor": f22Ports
};

export function hasCalibratedPorts(specId: string): boolean {
  return specId in PORT_SIDECARS;
}

/**
 * Exhaust ports for an aircraft.
 *
 * Calibrated metadata where it exists; otherwise the generic airframe
 * heuristic, which is explicitly a fallback and is why
 * `modelOwnsExteriorNozzle` defaults to false there — an aircraft we have not
 * measured is one whose nozzle geometry we cannot vouch for, so the procedural
 * nozzle hardware stays on and gives it *something* to exhaust from.
 */
export function exhaustPortsFor(spec: AircraftSpec): ExhaustPort[] {
  const sidecar = PORT_SIDECARS[spec.id];
  if (sidecar) return sidecar();
  return heuristicPorts(spec);
}

/** How many engines an aircraft of this class carries. */
function engineCountFor(spec: AircraftSpec): number {
  if (hasAircraftTag(spec, "helicopter")) return 1;
  if (
    hasAircraftTag(spec, "airliner")
    || hasAircraftTag(spec, "cargo")
    || hasAircraftTag(spec, "tanker")
  ) {
    return spec.scale >= 1.6 ? 4 : 2;
  }
  if (hasAircraftTag(spec, "bomber")) return 4;
  return 2;
}

/**
 * The last-resort layout, proportional to the airframe.
 *
 * Deliberately conservative: round apertures, no vectoring, no claim that the
 * model owns its nozzle. It puts a plausible engine on an unmeasured aircraft;
 * it does not pretend to know where the vent is.
 */
function heuristicPorts(spec: AircraftSpec): ExhaustPort[] {
  const span = airframeFor(spec).span;
  const count = engineCountFor(spec);
  const wingMounted =
    hasAircraftTag(spec, "airliner")
    || hasAircraftTag(spec, "cargo")
    || hasAircraftTag(spec, "tanker")
    || hasAircraftTag(spec, "bomber");
  const radius = span * (wingMounted ? 0.055 : 0.031);
  const diameter = radius * 2;

  const positions: THREE.Vector3[] = [];
  if (wingMounted) {
    const perSide = Math.max(1, Math.round(count / 2));
    for (let side = -1; side <= 1; side += 2) {
      for (let index = 0; index < perSide; index += 1) {
        const fraction = 0.22 + (index / Math.max(1, perSide)) * 0.28;
        positions.push(
          new THREE.Vector3(side * span * fraction, -span * 0.045, -span * 0.05)
        );
      }
    }
    positions.length = Math.min(positions.length, count);
  } else if (count === 1) {
    positions.push(new THREE.Vector3(0, -span * 0.015, -span * 0.44));
  } else {
    const separation = span * 0.055;
    for (let index = 0; index < count; index += 1) {
      const offset = (index - (count - 1) / 2) * separation * 2;
      positions.push(new THREE.Vector3(offset, -span * 0.018, -span * 0.45));
    }
  }

  return positions.map((position, index) =>
    createExhaustPort({
      id: `engine-${index}`,
      position,
      orientation: new THREE.Quaternion(),
      width: diameter,
      height: diameter,
      apertureShape: "round",
      interiorDepth: diameter * 1.4,
      plumeInset: diameter * 0.12,
      glowInset: diameter * 0.08,
      heatOriginInset: 0,
      wakeOriginInset: -diameter,
      modelOwnsExteriorNozzle: false
    })
  );
}
