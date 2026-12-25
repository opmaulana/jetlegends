import type { Cesium3DTile, Cesium3DTileFeature, Cesium3DTileset } from "cesium";
import type { SemanticBuilding } from "../../world/buildings/BuildingGraph";
import {
  buildingMatchesOsm,
  normalizedOsmId,
  type OsmCoverageDelta
} from "../../world/buildings/OsmCoverageSet";

const IDENTITY_PROPERTY = /(^id$|element.*id|osm.*id)/i;

/** Which properties carry a feature's OSM identity, resolved once per tile. */
interface IdentitySchema {
  idProperties: readonly string[];
  typeProperty?: string;
}

function identitySchema(feature: Cesium3DTileFeature): IdentitySchema {
  const propertyIds = feature.getPropertyIds();
  const byLowerCase = new Map(propertyIds.map((property) => [property.toLowerCase(), property]));
  return {
    idProperties: propertyIds.filter((property) => IDENTITY_PROPERTY.test(property)),
    typeProperty:
      byLowerCase.get("elementtype") ??
      byLowerCase.get("element_type") ??
      byLowerCase.get("osmtype")
  };
}

/**
 * A feature's OSM identities. Features of one tile share a schema, so the
 * caller resolves it once: reading every property of every feature (and the
 * property list twice) cost a first sighting milliseconds inside Cesium's
 * render. A feature the shared schema yields nothing for is scanned alone.
 */
function featureOsmIds(feature: Cesium3DTileFeature, schema?: IdentitySchema): string[] {
  const resolved = schema ?? identitySchema(feature);
  const ids: string[] = [];
  for (const property of resolved.idProperties) {
    const value = feature.getProperty(property);
    let normalized = normalizedOsmId(value);
    if (!normalized && value !== undefined && /^\d+$/.test(String(value))) {
      const elementType = String(
        (resolved.typeProperty && feature.getProperty(resolved.typeProperty)) ?? ""
      ).toLowerCase();
      const prefix = elementType.startsWith("way")
        ? "w"
        : elementType.startsWith("relation")
          ? "r"
          : elementType.startsWith("node")
            ? "n"
            : "";
      if (prefix) normalized = `${prefix}${value}`;
    }
    if (normalized) ids.push(normalized);
  }
  return ids.length === 0 && schema ? featureOsmIds(feature) : ids;
}

/**
 * Loaded-feature identity index; unknown premium coverage deliberately never suppresses geometry.
 *
 * Presence changes are also reported as deltas to `onDelta`, so a building
 * world running off the render thread can mirror the same set.
 */
export class OsmBuildingCoverageIndex {
  onDelta?: (delta: OsmCoverageDelta) => void;
  private readonly contentIds = new WeakMap<object, readonly string[]>();
  private readonly osmIdRefCounts = new Map<string, number>();
  private readonly removeVisibleListener: () => void;
  private readonly removeUnloadListener: () => void;
  private loggedSchema = false;
  revision = 0;

  constructor(tileset: Cesium3DTileset) {
    this.removeVisibleListener = tileset.tileVisible.addEventListener((tile: Cesium3DTile) => {
      const content = tile.content;
      if (this.contentIds.has(content)) return;
      if (import.meta.env.DEV && !this.loggedSchema && content.featuresLength > 0) {
        this.loggedSchema = true;
        console.info(
          `Cesium OSM Buildings feature schema: ${content.getFeature(0).getPropertyIds().join(", ")}`
        );
      }
      const contentIds = new Set<string>();
      const schema = content.featuresLength > 0 ? identitySchema(content.getFeature(0)) : undefined;
      for (let index = 0; index < content.featuresLength; index += 1) {
        for (const id of featureOsmIds(content.getFeature(index), schema)) {
          contentIds.add(id);
        }
      }
      this.contentIds.set(content, [...contentIds]);
      const added: string[] = [];
      for (const id of contentIds) {
        const count = this.osmIdRefCounts.get(id) ?? 0;
        this.osmIdRefCounts.set(id, count + 1);
        if (count === 0) added.push(id);
      }
      if (added.length > 0) {
        this.revision += 1;
        this.onDelta?.({ added, removed: [] });
      }
    });
    this.removeUnloadListener = tileset.tileUnload.addEventListener((tile: Cesium3DTile) => {
      const content = tile.content;
      const ids = this.contentIds.get(content);
      if (!ids) return;
      this.contentIds.delete(content);
      const removed: string[] = [];
      for (const id of ids) {
        const count = this.osmIdRefCounts.get(id) ?? 0;
        if (count <= 1) {
          if (this.osmIdRefCounts.delete(id)) removed.push(id);
        } else {
          this.osmIdRefCounts.set(id, count - 1);
        }
      }
      if (removed.length > 0) {
        this.revision += 1;
        this.onDelta?.({ added: [], removed });
      }
    });
  }

  matches(building: SemanticBuilding): boolean {
    return buildingMatchesOsm(building, this.osmIdRefCounts);
  }

  /** Every id currently present, for a mirror that starts late. */
  get presentIds(): string[] {
    return [...this.osmIdRefCounts.keys()];
  }

  get matchedIdentityCount(): number {
    return this.osmIdRefCounts.size;
  }

  destroy(): void {
    this.removeVisibleListener();
    this.removeUnloadListener();
    this.osmIdRefCounts.clear();
  }
}
