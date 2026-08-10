import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  apertureAspect,
  apertureRadius,
  interiorOrigin,
  resolveExhaustPort,
  type ResolvedExhaustPort
} from "../../src/aircraft/ExhaustPort";
import { exhaustPortsFor, hasCalibratedPorts } from "../../src/aircraft/exhaustPortCatalog";
import { getAircraftById } from "../../src/data/aircraft";

/**
 * The exhaust-port rig.
 *
 * The invariant under test: the afterburner is not attached *near* the
 * aircraft. It originates inside a specific engine, passes through that
 * engine's vent, and follows the actual nozzle vector — so the plume, heat
 * haze, soot and wake all agree about where the engine is and which way it is
 * pointing, in every attitude and at every deflection.
 */

const raptor = getAircraftById("f-22-raptor");
const ORIGIN = new THREE.Vector3();
const LEVEL = new THREE.Quaternion();

function resolve(nozzlePitch: number, index: number): ResolvedExhaustPort {
  const ports = exhaustPortsFor(raptor);
  return resolveExhaustPort(ports[index], ORIGIN, LEVEL, nozzlePitch);
}

describe("F-22 exhaust port geometry", () => {
  const ports = exhaustPortsFor(raptor);

  it("is calibrated rather than falling through to the heuristic", () => {
    expect(hasCalibratedPorts("f-22-raptor")).toBe(true);
  });

  it("has exactly two ports, symmetric about the centreline", () => {
    expect(ports).toHaveLength(2);
    const [left, right] = ports;
    expect(left.position.x).toBeLessThan(0);
    expect(right.position.x).toBeGreaterThan(0);
    expect(right.position.x).toBeCloseTo(-left.position.x, 6);
    expect(right.position.y).toBeCloseTo(left.position.y, 6);
    expect(right.position.z).toBeCloseTo(left.position.z, 6);
    // Aft of the CG, not at it.
    expect(left.position.z).toBeLessThan(-3);
  });

  it("sits on the measured nozzle geometry, not on wingspan fractions", () => {
    // Measured off the loaded, normalised model: a symmetric pair of
    // 2160-triangle meshes centred at x ±0.729, y −0.947, with their exit plane
    // at z −6.159. The height is the one that matters — an earlier revision had
    // −0.258, which drew the burner 0.69 m up over the fuselage spine instead
    // of in the vents.
    for (const port of ports) {
      expect(Math.abs(port.position.x)).toBeCloseTo(0.729, 3);
      expect(port.position.y).toBeCloseTo(-0.947, 3);
      expect(port.position.z).toBeCloseTo(-6.159, 3);
    }
  });

  it("matches the aperture to the asset rather than to the real aeroplane", () => {
    // The real F119 exit is a 1.9:1 slot. This *model's* nacelles measure
    // 0.793 x 0.808 — essentially round — and drawing a wide flat flame out of
    // a round modelled hole misses the vent just as surely as being in the
    // wrong place did.
    expect(apertureAspect(ports[0])).toBeCloseTo(1, 2);
    expect(ports[0].apertureShape).toBe("round");
    // Inside the measured nacelle cross-section, not larger than it.
    expect(ports[0].width).toBeLessThan(0.793);
    expect(apertureRadius(ports[0])).toBeGreaterThan(0.3);
  });

  it("runs its duct the measured length of the nozzle assembly", () => {
    // z −5.044 forward to −6.159 aft.
    expect(ports[0].interiorDepth).toBeCloseTo(1.115, 3);
  });

  it("declares that the model owns the visible nozzle exterior", () => {
    // The GLTF already carries the nozzle skin, so the effect layer must not
    // draw a second ring and petal assembly over it.
    for (const port of ports) expect(port.modelOwnsExteriorNozzle).toBe(true);
  });

  it("runs its duct forward of the exit, not behind it", () => {
    const port = ports[0];
    const resolved = resolveExhaustPort(port, ORIGIN, LEVEL, 0);
    const interior = interiorOrigin(port, resolved);
    // Aft is −Z, so the interior must sit at a *greater* Z than the exit.
    expect(interior.z).toBeGreaterThan(resolved.worldPosition.z);
    expect(port.interiorDepth).toBeGreaterThan(0);
  });

  it("starts the plume inside the mouth and the wake behind it", () => {
    const resolved = resolveExhaustPort(ports[0], ORIGIN, LEVEL, 0);
    // Plume density begins forward of the exit plane (inside), so it crosses
    // the vent smoothly instead of leaving a seam or a floating ball.
    expect(resolved.plumeOrigin.z).toBeGreaterThan(resolved.worldPosition.z);
    // …but only just: flame must not appear to originate in solid fuselage.
    expect(resolved.plumeOrigin.z - resolved.worldPosition.z).toBeLessThan(0.5);
    // The wake is air the jet has already passed through: aft of the exit.
    expect(resolved.wakeOrigin.z).toBeLessThan(resolved.worldPosition.z);
  });

  it("matches its vectoring limit to the physics' own thrust-vector angle", () => {
    // Twenty degrees in both places, or the visible deflection and the moment
    // the aircraft feels are two independently tuned numbers.
    const vectoring = ports[0].vectoring;
    expect(vectoring).toBeDefined();
    expect(THREE.MathUtils.radToDeg(vectoring!.maxDeflectionRad)).toBeCloseTo(20, 5);
  });

  it("hinges about a pivot forward of the exit, not about the plume centre", () => {
    const vectoring = ports[0].vectoring!;
    expect(vectoring.pivot.z).toBeGreaterThan(ports[0].position.z);
  });
});

describe("thrust vectoring moves the exhaust", () => {
  it("points straight aft with the nozzle centred", () => {
    const resolved = resolve(0, 0);
    expect(resolved.worldDirection.x).toBeCloseTo(0, 6);
    expect(resolved.worldDirection.y).toBeCloseTo(0, 6);
    expect(resolved.worldDirection.z).toBeCloseTo(-1, 6);
    expect(resolved.deflectionRad).toBeCloseTo(0, 9);
  });

  it("deflects the jet downward when the nozzle commands nose-up", () => {
    // Positive nozzlePitch commands nose-up, and a nozzle aft of the CG
    // achieves that by throwing the gas *down*. If this ever inverts, the plume
    // swings opposite to the moment the aircraft is actually feeling.
    const resolved = resolve(1, 0);
    expect(resolved.worldDirection.y).toBeLessThan(-0.2);
    expect(resolved.deflectionRad).toBeLessThan(0);
  });

  it("mirrors exactly for the opposite command", () => {
    const up = resolve(1, 0);
    const down = resolve(-1, 0);
    expect(down.worldDirection.y).toBeCloseTo(-up.worldDirection.y, 6);
    expect(down.worldDirection.z).toBeCloseTo(up.worldDirection.z, 6);
    expect(down.deflectionRad).toBeCloseTo(-up.deflectionRad, 6);
  });

  it("deflects by the full authored angle at full travel", () => {
    const resolved = resolve(1, 0);
    const angle = Math.asin(-resolved.worldDirection.y);
    expect(THREE.MathUtils.radToDeg(angle)).toBeCloseTo(20, 3);
  });

  it("clamps beyond full travel rather than over-rotating", () => {
    const full = resolve(1, 0);
    const beyond = resolve(4, 0);
    expect(beyond.deflectionRad).toBeCloseTo(full.deflectionRad, 9);
  });

  it("keeps both nozzles seated in their vents while the jet swings", () => {
    // The exit pivots about the nozzle's mechanical joint, so it barely moves
    // through twenty degrees of deflection. Rotating the plume about its
    // distant centre instead is what makes vectoring look like the whole effect
    // being waved around behind the aircraft.
    for (const index of [0, 1]) {
      const centred = resolve(0, index);
      const deflected = resolve(1, index);
      expect(deflected.worldPosition.distanceTo(centred.worldPosition)).toBeLessThan(0.25);
      // …and stays on its own side of the centreline.
      expect(Math.sign(deflected.worldPosition.x)).toBe(Math.sign(centred.worldPosition.x));
    }
  });

  it("moves every product origin together", () => {
    // Plume, heat and wake must all bend with the nozzle. One of them left on
    // the airframe axis is the defect this rig replaces.
    // Every origin lies aft of the mechanical pivot, so the whole assembly
    // swings down together when the jet is thrown down. The magnitudes differ
    // — the wake is furthest aft and therefore drops most — but nothing is left
    // behind on the airframe axis, which is the defect this rig replaces.
    const centred = resolve(0, 0);
    const deflected = resolve(1, 0);
    const drop = (a: ResolvedExhaustPort, b: ResolvedExhaustPort, key: "plumeOrigin" | "heatOrigin" | "wakeOrigin") =>
      b[key].y - a[key].y;
    expect(drop(deflected, centred, "plumeOrigin")).toBeGreaterThan(0.05);
    expect(drop(deflected, centred, "heatOrigin")).toBeGreaterThan(0.05);
    expect(drop(deflected, centred, "wakeOrigin")).toBeGreaterThan(
      drop(deflected, centred, "plumeOrigin")
    );
  });

  it("cannot change the aircraft's orientation", () => {
    // The port rig is presentation. It reads the effector; it never writes it.
    const orientation = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(0.2, 0.4, -0.1)
    );
    const before = orientation.clone();
    const position = new THREE.Vector3(10, 20, 30);
    const positionBefore = position.clone();
    resolveExhaustPort(exhaustPortsFor(raptor)[0], position, orientation, 1);
    expect(orientation.equals(before)).toBe(true);
    expect(position.equals(positionBefore)).toBe(true);
  });
});

describe("ports follow the airframe, not the velocity vector", () => {
  it("stays attached through a high-alpha attitude", () => {
    // At thirty degrees alpha the exhaust still leaves along the *body* axis.
    // Anything that keyed off the flight path would swing the plume off the
    // engine exactly when the aircraft is most visible from behind.
    const pitched = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.52, 0, 0));
    const ports = exhaustPortsFor(raptor);
    const resolved = resolveExhaustPort(ports[0], ORIGIN, pitched, 0);

    const expected = new THREE.Vector3(0, 0, -1).applyQuaternion(pitched);
    expect(resolved.worldDirection.angleTo(expected)).toBeLessThan(1e-6);

    // And the exit is exactly where the body puts it.
    const expectedPosition = ports[0].position.clone().applyQuaternion(pitched);
    expect(resolved.worldPosition.distanceTo(expectedPosition)).toBeLessThan(1e-6);
  });

  it("scales the aperture and the position with the model", () => {
    const ports = exhaustPortsFor(raptor);
    const unit = resolveExhaustPort(ports[0], ORIGIN, LEVEL, 0);
    const doubled = resolveExhaustPort(ports[0], ORIGIN, LEVEL, 0, 2);
    expect(doubled.width).toBeCloseTo(unit.width * 2, 6);
    expect(doubled.worldPosition.length()).toBeCloseTo(unit.worldPosition.length() * 2, 6);
  });

  it("agrees between its body-frame and world-frame transforms", () => {
    // The plume rides the body frame and the wake rides the world; both come
    // from the same resolve so they cannot disagree.
    const orientation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 0.7, 0.2));
    const position = new THREE.Vector3(5, -2, 8);
    const resolved = resolveExhaustPort(
      exhaustPortsFor(raptor)[0],
      position,
      orientation,
      0.6
    );
    const rebuilt = resolved.bodyPosition.clone().applyQuaternion(orientation).add(position);
    expect(rebuilt.distanceTo(resolved.worldPosition)).toBeLessThan(1e-6);

    const bodyDirection = new THREE.Vector3(0, 0, -1)
      .applyQuaternion(resolved.bodyQuaternion)
      .applyQuaternion(orientation);
    expect(bodyDirection.angleTo(resolved.worldDirection)).toBeLessThan(1e-6);
  });
});

describe("aircraft without calibrated ports get an honest fallback", () => {
  it("keeps the procedural nozzle for an unmeasured airframe", () => {
    const airliner = getAircraftById("airbus-a380-passenger-jet");
    expect(hasCalibratedPorts(airliner.id)).toBe(false);
    const ports = exhaustPortsFor(airliner);
    expect(ports.length).toBeGreaterThan(0);
    for (const port of ports) {
      // We cannot vouch for an unmeasured model's nozzle geometry, so the
      // procedural hardware stays on and the port stays round and unvectored.
      expect(port.modelOwnsExteriorNozzle).toBe(false);
      expect(port.apertureShape).toBe("round");
      expect(port.vectoring).toBeUndefined();
      expect(apertureAspect(port)).toBeCloseTo(1, 6);
    }
  });

  it("hangs transport engines out along the wing", () => {
    const ports = exhaustPortsFor(getAircraftById("airbus-a380-passenger-jet"));
    const spread = Math.max(...ports.map((port) => Math.abs(port.position.x)));
    expect(spread).toBeGreaterThan(apertureRadius(ports[0]) * 6);
  });
});
