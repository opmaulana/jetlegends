import {
  semanticTileBounds,
  semanticTileKey,
  SemanticTileStreamer,
  type SemanticStreamPosition,
  type SemanticTileKind,
  type SemanticWorldManifest
} from "../semantic";
import type { SemanticWaterFeature } from "../hydrology/SemanticWaterField";
import type { RegionalCharacterField, RegionalCharacterSignals } from "./RegionalCharacterField";

type EvidenceKind = "infrastructure" | "places" | "landUse" | "landCover";
type EvidenceFeature = SemanticWaterFeature & {
  primaryCategory?: string;
  alternateCategories?: readonly string[];
  taxonomyCategory?: string;
  taxonomyHierarchy?: readonly string[];
  aggregate?: {
    sourceFeatureCount: number;
    categoryCounts: Readonly<Record<string, number>>;
  };
};

interface WeightedToken {
  value: string;
  count: number;
}

/** Turns streamed Overture evidence into continuous, city-name-free character cells. */
export class RegionalEvidenceStreamer {
  private readonly streamers: SemanticTileStreamer<EvidenceFeature>[] = [];
  private readonly evidence = new Map<
    string,
    Partial<Record<EvidenceKind, readonly EvidenceFeature[]>>
  >();

  constructor(
    manifest: SemanticWorldManifest,
    private readonly field: RegionalCharacterField
  ) {
    for (const kind of ["infrastructure", "places", "landUse", "landCover"] as const) {
      const endpoint = manifest[kind];
      if (!endpoint) continue;
      this.streamers.push(
        new SemanticTileStreamer<EvidenceFeature>({
          kind: kind as SemanticTileKind,
          endpoint,
          overtureRelease: manifest.overtureRelease,
          availableLevels: manifest.availableLevels,
          indexedAddresses: manifest.tileIndex?.[kind],
          validateFeature: (feature) => Boolean(feature.id && feature.geometry),
          onActivate: (tile) => {
            const key = semanticTileKey(tile.address);
            const cell = this.evidence.get(key) ?? {};
            cell[kind] = tile.features;
            this.evidence.set(key, cell);
            this.publish(key, tile.address);
          },
          onDeactivate: (tile) => {
            const key = semanticTileKey(tile.address);
            const cell = this.evidence.get(key);
            if (!cell) return;
            delete cell[kind];
            if (Object.keys(cell).length) this.publish(key, tile.address);
            else {
              this.evidence.delete(key);
              this.field.remove(`overture:${key}`);
            }
          }
        })
      );
    }
  }

  update(positions: readonly SemanticStreamPosition[], metresPerPixel: number): void {
    for (const streamer of this.streamers) streamer.update(positions, metresPerPixel, 1);
  }

  destroy(): void {
    for (const streamer of this.streamers) streamer.destroy();
    for (const key of this.evidence.keys()) this.field.remove(`overture:${key}`);
    this.evidence.clear();
  }

  private publish(key: string, address: { z: number; x: number; y: number }): void {
    const cell = this.evidence.get(key) ?? {};
    const landUse = cell.landUse ?? [];
    const landCover = cell.landCover ?? [];
    const places = cell.places ?? [];
    const infrastructure = cell.infrastructure ?? [];
    const tokens = (features: readonly EvidenceFeature[]): WeightedToken[] =>
      features.flatMap((feature) => {
        if (feature.aggregate) {
          return Object.entries(feature.aggregate.categoryCounts).map(([value, count]) => ({
            value,
            count
          }));
        }
        return [
          {
            value: [
              feature.class,
              feature.subtype,
              feature.primaryCategory,
              ...(feature.alternateCategories ?? []),
              feature.taxonomyCategory,
              ...(feature.taxonomyHierarchy ?? [])
            ]
              .filter(Boolean)
              .join(" ")
              .toLowerCase(),
            count: 1
          }
        ];
      });
    const landUseTokens = tokens(landUse);
    const coverTokens = tokens(landCover);
    const placeTokens = tokens(places);
    const infrastructureTokens = tokens(infrastructure);
    const fraction = (values: readonly WeightedToken[], pattern: RegExp) => {
      const total = values.reduce((sum, token) => sum + token.count, 0);
      return total
        ? values.reduce((sum, token) => sum + (pattern.test(token.value) ? token.count : 0), 0) /
            total
        : 0;
    };
    const industrial = fraction(
      [...landUseTokens, ...infrastructureTokens],
      /industrial|manufactur|warehouse|storage|tank|oil|port|quay/
    );
    const built = fraction(landUseTokens, /residential|commercial|retail|industrial|airport/);
    const tree = fraction(coverTokens, /tree|forest|wood/);
    const arid = fraction(coverTokens, /desert|barren|sand|rock/);
    const settlement = fraction(placeTokens, /settlement|city|town|village|commercial|port/);
    const allBuiltTokens = [...landUseTokens, ...placeTokens, ...infrastructureTokens];
    const score = (pattern: RegExp) => fraction(allBuiltTokens, pattern);
    const portEvidence = score(/\bport\b|harbou?r|quay|pier|dock|marine terminal|shipyard/);
    const tankStorageEvidence = score(
      /tank farm|oil terminal|petroleum storage|storage tank|fuel depot/
    );
    const manufacturingEvidence = score(/manufactur|factory|industrial|warehouse|works|plant/);
    const villageEvidence = fraction(placeTokens, /\bvillage\b|hamlet|rural settlement/);
    const resortEvidence = score(/resort|ski|aerialway|tourism|hotel|recreation/);
    const civicEvidence = score(/civic|government|courthouse|town hall|public administration/);
    const commercialEvidence = score(/commercial|shopping|retail|mall|business/);
    const airportEvidence = score(/airport|aerodrome|airfield|aviation|terminal/);
    const parkEvidence = score(/\bpark\b|protected area|recreation ground|garden/);
    const bounds = semanticTileBounds(address);
    const latitude = (bounds.north + bounds.south) * 0.5;
    const longitude = (bounds.east + bounds.west) * 0.5;
    const sourceCount = (features: readonly EvidenceFeature[]) =>
      features.reduce((sum, feature) => sum + (feature.aggregate?.sourceFeatureCount ?? 1), 0);
    const evidenceCount =
      sourceCount(landUse) +
      sourceCount(landCover) +
      sourceCount(places) +
      sourceCount(infrastructure);
    const signals: RegionalCharacterSignals = {
      meanAnnualTemperatureCelsius: 25 - Math.min(1, Math.abs(latitude) / 70) * 25,
      annualPrecipitationMillimeters: 850,
      elevationMeters: 0,
      terrainRuggedness: 0,
      populationDensityPerSquareKilometer: settlement * 4_000,
      builtAreaFraction: built,
      nightLightIntensity: Math.min(1, built * 0.65 + settlement * 0.35),
      treeCoverFraction: tree,
      aridLandFraction: arid,
      industrialLandFraction: industrial,
      roadIntersectionDensity: 0,
      distanceToCoastMeters: 100_000,
      distanceToRiverMeters: 25_000,
      sourceConfidence: Math.min(0.92, evidenceCount / 20),
      portEvidence,
      tankStorageEvidence,
      manufacturingEvidence,
      villageEvidence,
      resortEvidence,
      civicEvidence,
      commercialEvidence,
      airportEvidence,
      parkEvidence
    };
    this.field.install(`overture:${key}`, {
      latitude,
      longitude,
      radiusMeters:
        Math.hypot(
          (bounds.north - bounds.south) * 111_132,
          (bounds.east - bounds.west) * 111_320 * Math.cos((latitude * Math.PI) / 180)
        ) * 0.55,
      signals,
      sources: [
        ...(landUse.length ? ["Overture Land Use"] : []),
        ...(landCover.length ? ["Overture Land Cover"] : []),
        ...(places.length ? ["Overture Places"] : []),
        ...(infrastructure.length ? ["Overture Infrastructure"] : [])
      ]
    });
  }
}
