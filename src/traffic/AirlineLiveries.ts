import * as THREE from "three";
import type { TrafficCategory } from "./TrafficMetadataResolver";

/**
 * Operator colours, applied over one base model per family.
 *
 * ## Why liveries are a material tweak and not fifty GLBs
 *
 * The obvious way to show airlines is one model per operator. It is also the
 * wrong one: it multiplies download size and memory by the number of airlines
 * for a difference that is, at the distances live traffic is actually seen from,
 * a colour. One base 747 and one base A320, tinted per operator and cached,
 * gives the same read for a fraction of the cost.
 *
 * ## Why unknown operators go neutral rather than getting a guess
 *
 * A wrong livery is worse than no livery. An aircraft in plain white is
 * unremarkable and correct-looking; the same aircraft in the wrong airline's
 * colours is a mistake the player can actually notice. Anything the metadata
 * resolver could not identify is therefore left neutral.
 */

/** A minimal livery: fuselage base colour, and an accent for the tail. */
export interface Livery {
  name: string;
  base: number;
  accent: number;
}

const NEUTRAL: Livery = { name: "Unmarked", base: 0xf2f4f7, accent: 0xb9c2cc };

/**
 * Operator colours keyed by ICAO airline designator.
 *
 * The designator is the first three letters of a callsign, which is the one
 * piece of operator identity the state-vector feed reliably carries.
 */
const LIVERIES: Record<string, Livery> = {
  BAW: { name: "British Airways", base: 0xf3f4f6, accent: 0x1d3c68 },
  DLH: { name: "Lufthansa", base: 0xf5f6f7, accent: 0x0c2340 },
  AFR: { name: "Air France", base: 0xf4f5f7, accent: 0x002157 },
  UAE: { name: "Emirates", base: 0xf6f6f4, accent: 0xd71921 },
  KLM: { name: "KLM", base: 0x63b3e8, accent: 0x00a1de },
  SIA: { name: "Singapore Airlines", base: 0xf3f4f5, accent: 0x1b2b4b },
  UAL: { name: "United", base: 0xe9edf2, accent: 0x1414aa },
  AAL: { name: "American", base: 0xd7dce2, accent: 0x9da6b2 },
  DAL: { name: "Delta", base: 0xf1f3f6, accent: 0x9b1631 },
  SWA: { name: "Southwest", base: 0x2f4c66, accent: 0xf9b612 },
  RYR: { name: "Ryanair", base: 0xf2f4f6, accent: 0x073590 },
  EZY: { name: "easyJet", base: 0xf47216, accent: 0xf47216 },
  QTR: { name: "Qatar Airways", base: 0xf3f3f4, accent: 0x5c0632 },
  ANA: { name: "All Nippon", base: 0xeef1f5, accent: 0x13448f },
  FDX: { name: "FedEx", base: 0xf2f3f5, accent: 0x4d148c },
  UPS: { name: "UPS", base: 0xd8c8a8, accent: 0x351c15 }
};

/**
 * The operator designator carried by a callsign, if it has one.
 *
 * Airline callsigns are three letters plus a flight number ("BAW117"). Private
 * and general-aviation traffic reports its registration instead ("N512BA"),
 * which has no operator in it — so anything that does not match the airline
 * shape returns null rather than a made-up three-letter code.
 */
export function operatorFromCallsign(callsign: string | null | undefined): string | null {
  const trimmed = (callsign ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}\d/.test(trimmed)) return null;
  return trimmed.slice(0, 3);
}

/** The livery for an operator, or the neutral scheme if it is not known. */
export function liveryForOperator(callsign: string | null | undefined): Livery {
  const designator = operatorFromCallsign(callsign);
  if (!designator) return NEUTRAL;
  return LIVERIES[designator] ?? NEUTRAL;
}

/**
 * Neutralise a source model's own branding.
 *
 * Downloaded assets frequently arrive wearing a demo or manufacturer scheme,
 * and a fleet of aircraft all in the same asset-pack colours is worse than a
 * fleet in plain white. This is the one-time pass over the base model; per
 * operator tinting is applied to the clones.
 */
export function liveryFor(category: TrafficCategory, model: THREE.Object3D): void {
  // Nothing category-specific yet — the hook exists because the three source
  // models do not arrive in comparable states, and whichever one turns out to
  // need its branding removed should have that done here rather than per frame.
  void category;
  model.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
  });
}

/** Marks a clone as owning its materials, so the pass is done at most once. */
const OWNS_MATERIALS = "trafficOwnsMaterials";
/** Where a material's untinted colour is kept, so tinting stays idempotent. */
const PRISTINE_COLOR = "trafficPristineColor";
/** The livery currently applied to a clone, so reuse can skip or repaint. */
const APPLIED_LIVERY = "trafficAppliedLivery";

/**
 * Give a pooled clone its own materials.
 *
 * `Object3D.clone(true)` copies the graph but *shares* the materials, which is
 * normally exactly what you want — and is fatal here. Tinting a shared material
 * repaints every aircraft in that family, so one Emirates 777 turns the whole
 * Boeing fleet red. Each pooled clone therefore gets its own material instances
 * once, when it is created.
 *
 * The untinted colour is stashed at the same time. Tinting has to be computed
 * from that rather than from the material's current colour: `lerp` toward a
 * target is not idempotent, so tinting an already-tinted material once per
 * frame walks it all the way to the livery base and every aeroplane ends up a
 * flat block of airline colour.
 */
export function isolateMaterials(model: THREE.Object3D): void {
  if (model.userData[OWNS_MATERIALS]) return;
  model.userData[OWNS_MATERIALS] = true;
  model.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    if (Array.isArray(mesh.material)) {
      mesh.material = mesh.material.map((material) => cloneWithPristine(material));
    } else {
      mesh.material = cloneWithPristine(mesh.material);
    }
  });
}

function cloneWithPristine(material: THREE.Material): THREE.Material {
  const copy = material.clone();
  const standard = copy as THREE.MeshStandardMaterial;
  if (standard.color) {
    copy.userData = { ...copy.userData, [PRISTINE_COLOR]: standard.color.clone() };
  }
  return copy;
}

/**
 * Apply an operator's colours to a posed clone.
 *
 * Idempotent and cheap to call repeatedly: it returns immediately when the
 * clone already wears this livery, which is the common case for an aircraft
 * that stays in view, and recomputes from the pristine colour when a pooled
 * clone is handed to a different operator.
 *
 * Requires `isolateMaterials` to have been called on the clone first.
 */
export function applyLivery(model: THREE.Object3D, livery: Livery): void {
  if (model.userData[APPLIED_LIVERY] === livery.name) return;
  model.userData[APPLIED_LIVERY] = livery.name;
  const target = new THREE.Color(livery.base);
  model.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      const standard = material as THREE.MeshStandardMaterial;
      if (!standard?.color) continue;
      const pristine = standard.userData?.[PRISTINE_COLOR] as THREE.Color | undefined;
      // Tint rather than replace: the model's own shading detail survives, and
      // an aircraft keeps its windows, engines and gear.
      standard.color.copy(pristine ?? standard.color).lerp(target, 0.55);
    }
  });
}
