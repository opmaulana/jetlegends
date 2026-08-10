import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  applyLivery,
  isolateMaterials,
  liveryForOperator,
  operatorFromCallsign
} from "../../src/traffic/AirlineLiveries";

/**
 * Operator liveries, and the two ways tinting shared materials goes wrong.
 *
 * Both are why this was implemented but left unwired: `Object3D.clone(true)`
 * shares materials, and `Color.lerp` toward a target is not idempotent. Either
 * one on its own turns a fleet into a single block of airline colour.
 */

function aircraft(color = 0x808080): THREE.Object3D {
  const group = new THREE.Group();
  group.add(new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color })
  ));
  return group;
}

function firstColor(model: THREE.Object3D): THREE.Color {
  let found: THREE.Color | null = null;
  model.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!found && mesh.isMesh) {
      found = (mesh.material as THREE.MeshStandardMaterial).color;
    }
  });
  if (!found) throw new Error("no material");
  return found;
}

describe("operator identity comes from the callsign or not at all", () => {
  it("reads an airline designator from an airline callsign", () => {
    expect(operatorFromCallsign("BAW117")).toBe("BAW");
    expect(liveryForOperator("UAE202").name).toBe("Emirates");
  });

  it("refuses to invent an operator for a registration", () => {
    // Private traffic reports its registration, which has no operator in it.
    expect(operatorFromCallsign("N512BA")).toBeNull();
    expect(liveryForOperator("N512BA").name).toBe("Unmarked");
    expect(liveryForOperator("").name).toBe("Unmarked");
  });

  it("leaves an airline it has no colours for unmarked rather than guessing", () => {
    expect(liveryForOperator("ZZZ999").name).toBe("Unmarked");
  });
});

describe("tinting one aircraft does not repaint the fleet", () => {
  it("gives each pooled clone its own materials", () => {
    const source = aircraft();
    const a = source.clone(true);
    const b = source.clone(true);
    isolateMaterials(a);
    isolateMaterials(b);

    applyLivery(a, liveryForOperator("UAE202"));

    // The sibling clone, and the source, must be untouched.
    expect(firstColor(b).getHex()).toBe(0x808080);
    expect(firstColor(source).getHex()).toBe(0x808080);
    expect(firstColor(a).getHex()).not.toBe(0x808080);
  });

  it("does not drift when the same livery is applied every frame", () => {
    // `lerp` toward a target is not idempotent: re-tinting an already-tinted
    // material once per frame walks it all the way to the livery base, and
    // every aeroplane ends up a flat block of airline colour.
    const model = aircraft();
    isolateMaterials(model);
    const livery = liveryForOperator("BAW117");

    applyLivery(model, livery);
    const afterOnce = firstColor(model).getHex();
    for (let frame = 0; frame < 200; frame += 1) applyLivery(model, livery);

    expect(firstColor(model).getHex()).toBe(afterOnce);
  });

  it("repaints cleanly when a pooled clone is reused by another operator", () => {
    // The pool hands clones out to whichever aircraft needs one, so the same
    // object goes from Emirates to KLM. The second livery must be computed from
    // the pristine colour, not layered over the first.
    const reused = aircraft();
    isolateMaterials(reused);
    applyLivery(reused, liveryForOperator("UAE202"));
    applyLivery(reused, liveryForOperator("KLM801"));

    const fresh = aircraft();
    isolateMaterials(fresh);
    applyLivery(fresh, liveryForOperator("KLM801"));

    expect(firstColor(reused).getHex()).toBe(firstColor(fresh).getHex());
  });

  it("returns an unmarked aircraft to neutral rather than stacking tints", () => {
    const model = aircraft();
    isolateMaterials(model);
    applyLivery(model, liveryForOperator("UAE202"));
    applyLivery(model, liveryForOperator("N512BA"));

    const neutral = aircraft();
    isolateMaterials(neutral);
    applyLivery(neutral, liveryForOperator("N512BA"));

    expect(firstColor(model).getHex()).toBe(firstColor(neutral).getHex());
  });
});
