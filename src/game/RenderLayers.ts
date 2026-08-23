/**
 * Player-facing render layer switchboard.
 *
 * Every entry here maps onto a visibility control that already exists in a renderer - a
 * `setVisibility` argument, a representation tier, a night LOD weight, or a Cesium primitive's
 * `show`. Nothing in this file invents a new visual state; it only exposes the ones the engine
 * already has so a layer's frame cost can be attributed by switching it off and watching the HUD.
 *
 * Deliberately distinct from `WorldPerformanceIsolation`. Those arms are immutable for the
 * lifetime of a page so a deterministic benchmark cannot drift mid-capture. These are live,
 * unrestricted, and never consulted by the benchmark harness.
 */

export type RenderLayerGroup =
  | "Base map"
  | "World data"
  | "Building detail"
  | "Road detail"
  | "Night lighting"
  | "Water";

export interface RenderLayerDefinition {
  id: RenderLayerId;
  label: string;
  group: RenderLayerGroup;
  /** What switching this off actually stops the engine from drawing. */
  hint: string;
}

export const RENDER_LAYER_DEFINITIONS = [
  // Base map -----------------------------------------------------------------
  {
    id: "baseImagery",
    label: "Satellite imagery",
    group: "Base map",
    hint: "Copernicus/Sentinel base raster layers."
  },
  {
    id: "baseTerrain",
    label: "Terrain surface",
    group: "Base map",
    hint: "The Cesium globe itself. Off leaves civilization geometry over empty space."
  },
  {
    id: "osmBuildings",
    label: "OSM 3D buildings",
    group: "Base map",
    hint: "Cesium OSM Buildings tileset, separate from the Overture city."
  },

  // World data ---------------------------------------------------------------
  {
    id: "overtureBuildings",
    label: "Overture buildings",
    group: "World data",
    hint: "The whole semantic city: every representation tier at once."
  },
  {
    id: "overtureRoads",
    label: "Overture road surfaces",
    group: "World data",
    hint: "Road carriageway geometry. Road semantics keep streaming either way."
  },

  // Building detail ----------------------------------------------------------
  {
    id: "buildingMassing",
    label: "Massing tier",
    group: "Building detail",
    hint: "Distant low-cost city mass. The widest-area building layer."
  },
  {
    id: "buildingStructural",
    label: "Structural tier",
    group: "Building detail",
    hint: "Mid-range instanced buildings."
  },
  {
    id: "buildingFull",
    label: "Full tier",
    group: "Building detail",
    hint: "Closest instanced buildings plus exact-footprint meshes."
  },
  {
    id: "buildingObstruction",
    label: "Obstruction lights",
    group: "Building detail",
    hint: "Red aviation hazard beacons on tall structures."
  },

  // Road detail --------------------------------------------------------------
  {
    id: "roadGlow",
    label: "Road glow",
    group: "Road detail",
    hint: "Corridor glow that carries the road network at altitude."
  },
  {
    id: "roadLamps",
    label: "Street lamps",
    group: "Road detail",
    hint: "Individually placed lamp fixtures."
  },
  {
    id: "roadTraffic",
    label: "Traffic",
    group: "Road detail",
    hint: "Moving vehicle headlights and taillights."
  },

  // Night lighting -----------------------------------------------------------
  {
    id: "nightWindows",
    label: "Windows",
    group: "Night lighting",
    hint: "Individual lit panes - the innermost facade tier."
  },
  {
    id: "nightFloors",
    label: "Floor banding",
    group: "Night lighting",
    hint: "Per-storey banding within a lit building."
  },
  {
    id: "nightAggregate",
    label: "Building emission",
    group: "Night lighting",
    hint: "Whole-building glow on real footprint geometry."
  },
  {
    id: "nightProxy",
    label: "Distant mass light",
    group: "Night lighting",
    hint: "Whole-mass light before facades resolve."
  },
  {
    id: "nightSpill",
    label: "Light spill",
    group: "Night lighting",
    hint: "Light landing on ground and facades near its source."
  },
  {
    id: "earthNight",
    label: "Earth at night",
    group: "Night lighting",
    hint: "NASA Black Marble imagery at global altitude."
  },

  // Water --------------------------------------------------------------------
  {
    id: "hydroRivers",
    label: "Rivers",
    group: "Water",
    hint: "HydroRIVERS reach geometry."
  },
  {
    id: "hydroLakes",
    label: "Lakes",
    group: "Water",
    hint: "HydroLAKES polygons."
  }
] as const satisfies readonly RenderLayerDefinition[];

export type RenderLayerId =
  | "baseImagery"
  | "baseTerrain"
  | "osmBuildings"
  | "overtureBuildings"
  | "overtureRoads"
  | "buildingMassing"
  | "buildingStructural"
  | "buildingFull"
  | "buildingObstruction"
  | "roadGlow"
  | "roadLamps"
  | "roadTraffic"
  | "nightWindows"
  | "nightFloors"
  | "nightAggregate"
  | "nightProxy"
  | "nightSpill"
  | "earthNight"
  | "hydroRivers"
  | "hydroLakes";

export type RenderLayerState = Record<RenderLayerId, boolean>;

export const RENDER_LAYER_IDS: readonly RenderLayerId[] = RENDER_LAYER_DEFINITIONS.map(
  (definition) => definition.id
);

export const RENDER_LAYER_GROUPS: readonly RenderLayerGroup[] = [
  "Base map",
  "World data",
  "Building detail",
  "Road detail",
  "Night lighting",
  "Water"
];

/** Everything on. This is the shipping visual, so the panel starts neutral. */
export function defaultRenderLayers(): RenderLayerState {
  return Object.fromEntries(RENDER_LAYER_IDS.map((id) => [id, true])) as RenderLayerState;
}

/**
 * Fill in any layer a persisted settings blob predates, and drop ids that no longer exist.
 *
 * Settings survive across builds, so an older save must not be able to leave a newly added
 * layer `undefined` and switch it off by accident.
 */
export function normalizeRenderLayers(value: unknown): RenderLayerState {
  const source = (value ?? {}) as Partial<Record<RenderLayerId, unknown>>;
  const resolved = defaultRenderLayers();
  for (const id of RENDER_LAYER_IDS) {
    if (typeof source[id] === "boolean") resolved[id] = source[id] as boolean;
  }
  return resolved;
}

export function renderLayersAllEnabled(layers: RenderLayerState): boolean {
  return RENDER_LAYER_IDS.every((id) => layers[id]);
}

/** Layers currently switched off, for a compact "what am I looking at" readout. */
export function disabledRenderLayers(layers: RenderLayerState): RenderLayerId[] {
  return RENDER_LAYER_IDS.filter((id) => !layers[id]);
}
