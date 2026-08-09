import * as THREE from "three";
import type { TrafficCategory } from "./TrafficMetadataResolver";

/**
 * The three aircraft families live traffic is drawn as, and their level of
 * detail.
 *
 * ## Three models, not fifty
 *
 * Every aeroplane in the sky used to be the same capsule-and-box silhouette.
 * Replacing that with the real fleet is not an option — it means either a
 * hundred GLBs to download or a hundred wrong ones — but it does not need to be.
 * A player can tell a widebody from a narrowbody from a business jet, and cannot
 * tell a 737-800 from a 737-900 at four kilometres. Three good models cover the
 * distinction that is actually visible.
 *
 * ## Why the level of detail matters more here than anywhere else
 *
 * The player's own aircraft is one model at one distance. Traffic is up to
 * several dozen, most of them far away, all of them added to a scene that is
 * already drawing terrain, buildings and weather. Dropping full GLBs in
 * indiscriminately is the fastest way to turn a smooth frame rate into a bad
 * one, and the aircraft that would cost the most are precisely the ones too
 * distant to see.
 *
 * So: the real model close in, where its shape can be perceived; a simplified
 * one at medium range; and a cheap impostor beyond that, where an aeroplane is a
 * few pixels and any silhouette reads identically.
 */

export interface TrafficAssetDescriptor {
  category: TrafficCategory;
  url: string;
  /**
   * Real wingspan, metres — used to scale the loaded model to life size.
   *
   * Source assets are authored at wildly different scales, and an aircraft that
   * is twice its real size at ten kilometres does not look like a bigger
   * aeroplane, it looks like a nearer one. Normalising against a published
   * dimension is the only way distance reads honestly.
   */
  wingspanMeters: number;
}

export const TRAFFIC_ASSETS: Record<TrafficCategory, TrafficAssetDescriptor> = {
  boeing: {
    category: "boeing",
    url: "models/boeing_747-8f.glb",
    // 747-8: 68.4 m.
    wingspanMeters: 68.4
  },
  airbus: {
    category: "airbus",
    url: "models/airbus_a320.glb",
    // A320 with sharklets: 35.8 m.
    wingspanMeters: 35.8
  },
  private: {
    category: "private",
    url: "models/uploads_files_2139909_private_jet_black.glb",
    // A large-cabin business jet, near enough.
    wingspanMeters: 28.7
  }
};

/** Distance bands, metres, at which the representation changes. */
export const LOD_FULL_METERS = 5_000;
export const LOD_SIMPLE_METERS = 20_000;

export type TrafficDetail = "full" | "simple" | "impostor";

/**
 * Which representation to draw at a given distance.
 *
 * The bands are generous on purpose. A player who flies *toward* an aircraft
 * should never see it change: by the time the shape is legible it has been the
 * full model for kilometres.
 */
export function detailForDistance(distanceMeters: number): TrafficDetail {
  if (distanceMeters <= LOD_FULL_METERS) return "full";
  if (distanceMeters <= LOD_SIMPLE_METERS) return "simple";
  return "impostor";
}

/**
 * Scale factor that brings a loaded model to its real size.
 *
 * Measured from the model's own bounding box rather than trusted from the file,
 * because the one thing source assets reliably disagree about is units.
 */
export function lifeSizeScale(model: THREE.Object3D, wingspanMeters: number): number {
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  // The widest horizontal axis is the span, whichever way the model faces.
  const span = Math.max(size.x, size.z);
  if (!Number.isFinite(span) || span <= 1e-4) return 1;
  return wingspanMeters / span;
}

/**
 * How far the model's origin sits above its lowest point, once scaled.
 *
 * Source models place their origin wherever the author found convenient — the
 * belly, the wing root, the centre of the bounding box — so positioning one at
 * a ground elevation buries it or floats it by an arbitrary amount. Measuring
 * the offset and adding it puts the wheels on the surface, whichever convention
 * the asset happens to use.
 */
export function groundOffsetFor(model: THREE.Object3D, scale: number): number {
  const box = new THREE.Box3().setFromObject(model);
  if (!Number.isFinite(box.min.y)) return 0;
  return -box.min.y * scale;
}

/**
 * Strip the material detail that cannot be seen at range.
 *
 * Applied to the medium-detail copy: the geometry still reads correctly, but
 * normal, roughness and emissive maps are dropped, which is most of the texture
 * bandwidth for none of the visible difference at five kilometres and beyond.
 */
export function simplifyMaterials(model: THREE.Object3D): void {
  model.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    mesh.material = materials.map((material) => {
      const source = material as THREE.MeshStandardMaterial;
      const simple = new THREE.MeshLambertMaterial({
        color: source.color?.clone() ?? new THREE.Color(0xdde4ea),
        map: source.map ?? null
      });
      return simple;
    });
    mesh.castShadow = false;
    mesh.receiveShadow = false;
  });
}
