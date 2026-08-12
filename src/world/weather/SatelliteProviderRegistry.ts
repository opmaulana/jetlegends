export type SatellitePlatform = "goes-east" | "goes-west" | "mtg" | "himawari" | "viirs";

export interface SatelliteImageryProvider {
  id: string;
  platform: SatellitePlatform;
  coverage: readonly [west: number, south: number, east: number, north: number];
  typicalLatencyMinutes: number;
  tileUrl(time: Date, z: number, x: number, y: number): string;
  attribution: string;
  enabled: boolean;
}

/** Selects the lowest-latency enabled platform covering a location. */
export class SatelliteProviderRegistry {
  private readonly providers = new Map<string, SatelliteImageryProvider>();

  register(provider: SatelliteImageryProvider): void {
    this.providers.set(provider.id, provider);
  }

  unregister(id: string): void {
    this.providers.delete(id);
  }

  select(latitude: number, longitude: number): SatelliteImageryProvider | null {
    const candidates = [...this.providers.values()].filter((provider) =>
      provider.enabled && covers(provider.coverage, latitude, longitude)
    );
    return candidates.sort((left, right) => left.typicalLatencyMinutes - right.typicalLatencyMinutes)[0]
      ?? null;
  }

  list(): readonly SatelliteImageryProvider[] {
    return [...this.providers.values()];
  }

  static defaults(): SatelliteProviderRegistry {
    const registry = new SatelliteProviderRegistry();
    registry.register(gibsProvider(
      "nasa-gibs-goes-east",
      "goes-east",
      "GOES-East_ABI_Band13_Clean_Infrared",
      [-140, -60, -5, 60],
      25
    ));
    registry.register(gibsProvider(
      "nasa-gibs-goes-west",
      "goes-west",
      "GOES-West_ABI_Band13_Clean_Infrared",
      [140, -60, -90, 60],
      25
    ));
    registry.register(gibsProvider(
      "nasa-gibs-himawari",
      "himawari",
      "Himawari_AHI_Band13_Clean_Infrared",
      [80, -60, -140, 60],
      30
    ));
    registry.register(gibsProvider(
      "nasa-gibs-viirs-global",
      "viirs",
      "VIIRS_SNPP_CorrectedReflectance_TrueColor",
      [-180, -85, 180, 85],
      180
    ));
    const mtgTemplate = import.meta.env.VITE_EUMETVIEW_MTG_TILE_URL?.trim();
    if (mtgTemplate) {
      registry.register({
        id: "eumetview-mtg",
        platform: "mtg",
        coverage: [-65, -65, 75, 75],
        typicalLatencyMinutes: 15,
        tileUrl: (time, z, x, y) => substitute(mtgTemplate, time, z, x, y),
        attribution: "EUMETSAT EUMETView",
        enabled: true
      });
    }
    return registry;
  }
}

function gibsProvider(
  id: string,
  platform: SatellitePlatform,
  layer: string,
  coverage: SatelliteImageryProvider["coverage"],
  latency: number
): SatelliteImageryProvider {
  return {
    id,
    platform,
    coverage,
    typicalLatencyMinutes: latency,
    tileUrl: (time, z, x, y) =>
      `https://gibs.earthdata.nasa.gov/wmts/epsg3857/nrt/${layer}/default/` +
      `${time.toISOString().slice(0, 10)}/GoogleMapsCompatible_Level9/${z}/${y}/${x}.jpg`,
    attribution: "NASA Global Imagery Browse Services (GIBS)",
    enabled: true
  };
}

function covers(
  [west, south, east, north]: SatelliteImageryProvider["coverage"],
  latitude: number,
  longitude: number
): boolean {
  const longitudeCovered = west <= east
    ? longitude >= west && longitude <= east
    : longitude >= west || longitude <= east;
  return latitude >= south && latitude <= north && longitudeCovered;
}

function substitute(template: string, time: Date, z: number, x: number, y: number): string {
  return template
    .replaceAll("{time}", encodeURIComponent(time.toISOString()))
    .replaceAll("{z}", String(z))
    .replaceAll("{x}", String(x))
    .replaceAll("{y}", String(y));
}
