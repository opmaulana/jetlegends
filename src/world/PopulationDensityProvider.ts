export const GPWV4_DATASET_NAME =
  "NASA SEDAC GPWv4 Population Density adjusted to 2015 UN WPP totals, Revision 11 (2020)";

const SERVICE =
  "https://gis.earthdata.nasa.gov/image/rest/services/gpw-v4/" +
  "gpw_v4_population_density_adjusted_to_2015_unwpp_country_totals_rev11/" +
  "ImageServer/getSamples";
const GPW_CELL_DEGREES = 1 / 120;
const TIME_2020 = 1_593_576_000_000;

interface SampleResponse {
  samples?: Array<{ value?: string | number }>;
}

/** Public NASA ImageServer sampler with a small in-memory 30 arc-second cache. */
export class PopulationDensityProvider {
  private readonly cache = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<number>>();

  constructor(private readonly network = typeof window !== "undefined") {}

  async getDensity(latitude: number, longitude: number): Promise<number> {
    if (!this.network || latitude < -60 || latitude > 90) return 0;
    const sampleLat = Math.round(latitude / GPW_CELL_DEGREES) * GPW_CELL_DEGREES;
    const sampleLon = Math.round(longitude / GPW_CELL_DEGREES) * GPW_CELL_DEGREES;
    const key = `${sampleLat.toFixed(5)},${sampleLon.toFixed(5)}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const request = this.fetchDensity(sampleLat, sampleLon)
      .then((density) => {
        this.cache.set(key, density);
        return density;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, request);
    return request;
  }

  private async fetchDensity(latitude: number, longitude: number): Promise<number> {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), 5_000);
    try {
      const geometry = JSON.stringify({
        x: longitude,
        y: latitude,
        spatialReference: { wkid: 4326 }
      });
      const params = new URLSearchParams({
        geometry,
        geometryType: "esriGeometryPoint",
        returnFirstValueOnly: "true",
        time: String(TIME_2020),
        f: "json"
      });
      const response = await fetch(`${SERVICE}?${params}`, { signal: controller.signal });
      if (!response.ok) return 0;
      const body = await response.json() as SampleResponse;
      const density = Number(body.samples?.[0]?.value ?? 0);
      return Number.isFinite(density) && density > 0 ? density : 0;
    } catch {
      return 0;
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }
}

export type PopulationSettlementClass = "none" | "village" | "town" | "city" | "metropolis";

export function settlementClassForDensity(density: number): PopulationSettlementClass {
  if (density < 25) return "none";
  if (density < 250) return "village";
  if (density < 1_000) return "town";
  if (density < 5_000) return "city";
  return "metropolis";
}
