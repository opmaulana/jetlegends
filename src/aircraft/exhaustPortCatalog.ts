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
 * node names like "Cube.052_71" and mesh names like "Object_59", and a generic
 * "the aftmost mesh is the nozzle" rule is
 * actively wrong on arbitrary aircraft, which contain tail hooks, doors,
 * fairings, tails and fuselage panels behind or around the engine. A rule that
 * silently picks the wrong mesh is worse than no rule.
 *
 * Material names look tempting on this asset — it has "Rocket_Main",
 * "Rocket_Blue" and "Rocket_Black" — but they are the *missiles*: they measure
 * out at mid-body, below the centreline, nowhere near the tail. Naming is a
 * hint, never evidence. Geometry is evidence.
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
 * ## Provenance
 *
 * The F-22's numbers are measured off the loaded, normalised model — see the
 * block on the constants below. An earlier revision of this file derived them
 * from wingspan fractions and got the nozzle height wrong by 0.69 m, which put
 * the burner over the fuselage spine instead of in the vents. Measure the
 * asset; do not infer it from the real aeroplane.
 */

/**
 * F-22 nozzle geometry, measured from the loaded and normalised model.
 *
 * ## How these were obtained
 *
 * Not estimated. The asset was loaded through `loadAircraftModel` — so span
 * normalisation to 13.6 m, CG recentring and the hidden-node exclusion that
 * `visibleBounds` performs are all applied — and every visible mesh in the tail
 * region was measured in the model's own frame.
 *
 * The nozzles are unambiguous once you look: a symmetric pair of 2160-triangle
 * meshes (by far the densest geometry aft), centred at x ±0.729, y −0.947,
 * z −5.601, each 0.793 × 0.808 × 1.115 m, running from z −5.044 forward to
 * z −6.159 aft. Everything else back there is 26–384 triangles of fuselage and
 * tail.
 *
 * ## What was wrong before, and why it looked wrong
 *
 * The previous numbers came from span fractions in `EngineVisuals`. Two of the
 * three were nearly right — x ±0.734 against a measured ±0.729, and z −6.174
 * against a measured exit plane at −6.159 — but **y was −0.258 against a
 * measured −0.947**. The exhaust was being drawn 0.69 m above the engines,
 * which put the burner over the fuselage spine instead of in the vents. That is
 * the single reason the afterburner did not appear to come out of the nozzles.
 *
 * ## Aperture: match the asset, not the real aeroplane
 *
 * The real F119 exit is a flat 1.9:1 slot, and the old `nozzleAspect` encoded
 * that. **This model does not have one** — its nozzle nacelles measure
 * 0.793 wide by 0.808 tall, i.e. essentially round. Drawing a wide flat flame
 * out of a round modelled hole is just a different way of missing the vent, so
 * the aperture follows the geometry that is actually on screen.
 *
 * The width and height below are the measured nacelle cross-section inset for
 * the petal wall thickness. That inset is the one judgement call left here: a
 * bounding box measures the whole assembly, not the exit ring, so it cannot be
 * read directly off the geometry.
 */

/** Measured centre-line offset of each nozzle, metres. */
const F22_NOZZLE_X = 0.729;
/** Measured nozzle centre height. Was −0.258, which was the whole defect. */
const F22_NOZZLE_Y = -0.947;
/** Measured exit plane — the aft end of the nozzle assembly. */
const F22_NOZZLE_Z = -6.159;

/** Measured nacelle cross-section, inset for the petal wall. */
const F22_APERTURE_WIDTH = 0.70;
const F22_APERTURE_HEIGHT = 0.70;

/** Measured length of the nozzle assembly: z −5.044 → −6.159. */
const F22_ASSEMBLY_LENGTH = 1.115;

/**
 * How far the nozzle hinges forward of its exit, metres.
 *
 * Placed at the centre of the measured assembly, which is where a convergent-
 * divergent nozzle's actuator ring sits.
 */
const F22_PIVOT_AHEAD = F22_ASSEMBLY_LENGTH * 0.5;

function f22Ports(): ExhaustPort[] {
  return [-1, 1].map((side) =>
    createExhaustPort({
      id: side < 0 ? "f119-left" : "f119-right",
      position: new THREE.Vector3(side * F22_NOZZLE_X, F22_NOZZLE_Y, F22_NOZZLE_Z),
      // Both nozzles exhaust straight aft; the F-22's are not canted.
      orientation: new THREE.Quaternion(),
      width: F22_APERTURE_WIDTH,
      height: F22_APERTURE_HEIGHT,
      // Round, because this model's nozzles are round. The real F119's flat
      // slot is not present in the asset, and drawing one would miss the vent
      // just as surely as being in the wrong place did.
      apertureShape: "round",
      // The duct runs the measured length of the assembly, so the flame holder
      // sits at its forward end — inside the engine — rather than on the mouth.
      interiorDepth: F22_ASSEMBLY_LENGTH,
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
