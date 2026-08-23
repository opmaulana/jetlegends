import { stableUrbanSeed, urbanUnit } from "./UrbanSeeds.mjs";

export const URBAN_GEOMETRY_ARCHETYPE_CODES = Object.freeze({
  "source-exact": 0,
  "lowrise-gabled": 1,
  row: 2,
  perimeter: 3,
  warehouse: 4,
  slab: 5,
  "podium-tower": 6,
  "setback-tower": 7,
  "tapered-tower": 8,
  "cylindrical-tower": 9,
  "crowned-tower": 10,
  civic: 11
});

export function selectUrbanGeometryArchetype(building, morphology, metrics, landmark) {
  if (landmark) return "source-exact";
  if (metrics.polygonCount > 1 || metrics.holeCount > 0) return "source-exact";
  if (metrics.vertexCount > 24 || metrics.envelopeFill < 0.62) return "source-exact";
  if (morphology === "detached-lowrise") return "lowrise-gabled";
  if (morphology === "row-building") return "row";
  if (morphology === "perimeter-block" || morphology === "courtyard") return "perimeter";
  if (morphology === "warehouse" || morphology === "industrial") return "warehouse";
  if (morphology === "slab" || morphology === "hotel" || morphology === "mixed-use") return "slab";
  if (morphology === "podium" || morphology === "podium-tower") return "podium-tower";
  if (morphology === "setback-tower") return "setback-tower";
  if (morphology === "civic") return "civic";
  const roll = urbanUnit(stableUrbanSeed(`${building?.id ?? "unknown"}:silhouette`));
  if (morphology === "supertall") {
    if (roll < 0.5) return "tapered-tower";
    if (roll < 0.78) return "setback-tower";
    if (roll < 0.92) return "cylindrical-tower";
    return "crowned-tower";
  }
  if (morphology === "office-tower") {
    if (roll < 0.48) return "slab";
    if (roll < 0.76) return "podium-tower";
    if (roll < 0.94) return "setback-tower";
    return "crowned-tower";
  }
  if (roll < 0.36) return "podium-tower";
  if (roll < 0.66) return "setback-tower";
  if (roll < 0.88) return "tapered-tower";
  return "cylindrical-tower";
}

/** Compiler-side bucket cap. Rare families fold into the nearest cheap silhouette. */
export function capUrbanArchetypeBuckets(descriptors, maximumBuckets = 8) {
  const cap = Math.max(1, Math.floor(maximumBuckets));
  const counts = new Map();
  for (const descriptor of descriptors) {
    if (descriptor.geometryPath !== "instanced") continue;
    counts.set(descriptor.archetype, (counts.get(descriptor.archetype) ?? 0) + 1);
  }
  if (counts.size <= cap) return descriptors;
  const retained = new Set(
    [...counts.entries()]
      .sort(
        ([leftName, leftCount], [rightName, rightCount]) =>
          rightCount - leftCount || leftName.localeCompare(rightName)
      )
      .slice(0, cap)
      .map(([name]) => name)
  );
  const fallback = (archetype) => {
    if (retained.has(archetype)) return archetype;
    const candidates = archetype.includes("tower")
      ? ["setback-tower", "podium-tower", "slab", "perimeter"]
      : archetype === "warehouse"
        ? ["slab", "perimeter", "lowrise-gabled"]
        : ["perimeter", "slab", "lowrise-gabled"];
    return candidates.find((candidate) => retained.has(candidate)) ?? [...retained][0];
  };
  return descriptors.map((descriptor) =>
    descriptor.geometryPath === "instanced"
      ? { ...descriptor, archetype: fallback(descriptor.archetype) }
      : descriptor
  );
}
