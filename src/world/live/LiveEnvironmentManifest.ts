export type LiveRegionBounds = readonly [west: number, south: number, east: number, north: number];

export interface LiveCacheFieldMetadata {
  dataset: string;
  validTime: string;
  url: string;
  nativeResolutionDegrees?: number;
  normalizedResolutionDegrees?: number;
}

export interface LiveWeatherRegion {
  id: string;
  bbox: LiveRegionBounds;
  provider: string;
  satellite: string;
  product: string;
  validTime: string;
  updateTime: string;
  resolutionDegrees: number;
  url: string;
  confidence: number;
  physicalFields: readonly string[];
  /** Geographic edge width used by the authority router, never a visual preset. */
  featherDegrees?: number;
  estimatedBytes?: number;
}

export interface LiveOceanRegion {
  id: string;
  bbox: LiveRegionBounds;
  provider: string;
  url: string;
  confidence: number;
  colour?: LiveCacheFieldMetadata;
  waves?: LiveCacheFieldMetadata;
  currents?: LiveCacheFieldMetadata;
  featherDegrees?: number;
  estimatedBytes?: number;
}

export interface LiveEnvironmentManifestDocument {
  schemaVersion: 1;
  revision: string;
  generatedAt: string;
  weather: { regions: readonly LiveWeatherRegion[] };
  ocean: { regions: readonly LiveOceanRegion[] };
}

type LiveRegion = LiveWeatherRegion | LiveOceanRegion;
type Domain = "weather" | "ocean";

const INDEX_STEP_DEGREES = 15;
const MAXIMUM_REGIONS = 2_048;
const MANIFEST_TTL_MILLISECONDS = 5 * 60_000;

/**
 * Immutable spatial index for one deployment manifest revision.
 *
 * Regions are assigned to coarse geographic buckets once at load time. Runtime
 * lookup touches only the current bucket and never scans the global manifest.
 */
export class LiveEnvironmentManifestIndex {
  readonly document: LiveEnvironmentManifestDocument;
  private readonly weatherBuckets = new Map<string, LiveWeatherRegion[]>();
  private readonly oceanBuckets = new Map<string, LiveOceanRegion[]>();

  constructor(document: LiveEnvironmentManifestDocument) {
    validateLiveEnvironmentManifest(document);
    this.document = freezeManifest(document);
    indexRegions(this.weatherBuckets, this.document.weather.regions);
    indexRegions(this.oceanBuckets, this.document.ocean.regions);
  }

  weatherAt(latitude: number, longitude: number): readonly LiveWeatherRegion[] {
    return lookup(this.weatherBuckets, latitude, longitude);
  }

  oceanAt(latitude: number, longitude: number): readonly LiveOceanRegion[] {
    return lookup(this.oceanBuckets, latitude, longitude);
  }

  /** Bounded, de-duplicated route lookup used by cache prefetchers. */
  alongRoute(
    domain: Domain,
    positions: readonly { latitude: number; longitude: number }[],
    maximum = 4
  ): readonly LiveRegion[] {
    const selected = new Map<string, LiveRegion>();
    for (const position of positions) {
      const regions =
        domain === "weather"
          ? this.weatherAt(position.latitude, position.longitude)
          : this.oceanAt(position.latitude, position.longitude);
      for (const region of regions) {
        if (!selected.has(region.id)) selected.set(region.id, region);
        if (selected.size >= maximum) return [...selected.values()];
      }
    }
    return [...selected.values()];
  }

  get revision(): string {
    return this.document.revision;
  }
}

/** Fetches manifest revisions atomically published by the deployment worker. */
export class LiveEnvironmentManifestProvider {
  private indexValue: LiveEnvironmentManifestIndex | null = null;
  private pending: Promise<LiveEnvironmentManifestIndex | null> | null = null;
  private lastAttemptMilliseconds = 0;
  private lastSuccessMilliseconds = 0;
  private requests = 0;
  private retries = 0;
  private cacheHits = 0;
  private failures = 0;
  private residentBytes = 0;
  private lastAttemptFailed = false;

  constructor(
    private readonly endpoint = import.meta.env.VITE_LIVE_ENVIRONMENT_MANIFEST_URL?.trim() ||
      "/world/live/manifest.json",
    private readonly ttlMilliseconds = MANIFEST_TTL_MILLISECONDS
  ) {}

  get index(): LiveEnvironmentManifestIndex | null {
    return this.indexValue;
  }

  load(force = false): Promise<LiveEnvironmentManifestIndex | null> {
    if (!this.endpoint) return Promise.resolve(this.indexValue);
    if (this.pending) return this.pending;
    const now = Date.now();
    if (!force && this.indexValue && now - this.lastSuccessMilliseconds < this.ttlMilliseconds) {
      this.cacheHits += 1;
      return Promise.resolve(this.indexValue);
    }
    if (!force && this.lastAttemptMilliseconds && now - this.lastAttemptMilliseconds < 15_000) {
      return Promise.resolve(this.indexValue);
    }

    if (this.lastAttemptFailed) this.retries += 1;
    this.requests += 1;
    this.lastAttemptMilliseconds = now;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    this.pending = fetch(new URL(this.endpoint, window.location.href), {
      signal: controller.signal,
      cache: "no-cache"
    })
      .then(async (response) => {
        if (response.status === 404 || response.status === 204) return this.indexValue;
        if (!response.ok) throw new Error(`Live environment manifest ${response.status}`);
        const installed = this.installDocument(
          (await response.json()) as LiveEnvironmentManifestDocument
        );
        this.lastAttemptFailed = false;
        return installed;
      })
      .catch((error) => {
        this.failures += 1;
        this.lastAttemptFailed = true;
        console.warn(
          "Live environment manifest unavailable; retaining last valid revision.",
          error
        );
        return this.indexValue;
      })
      .finally(() => {
        window.clearTimeout(timeout);
        this.pending = null;
      });
    return this.pending;
  }

  installDocument(document: LiveEnvironmentManifestDocument): LiveEnvironmentManifestIndex {
    const index = new LiveEnvironmentManifestIndex(document);
    if (this.indexValue && this.indexValue.revision === index.revision) {
      this.lastSuccessMilliseconds = Date.now();
      return this.indexValue;
    }
    this.indexValue = index;
    this.lastSuccessMilliseconds = Date.now();
    this.residentBytes = JSON.stringify(document).length;
    return index;
  }

  get telemetry() {
    return {
      configured: Boolean(this.endpoint),
      revision: this.indexValue?.revision ?? null,
      generatedAt: this.indexValue?.document.generatedAt ?? null,
      weatherRegions: this.indexValue?.document.weather.regions.length ?? 0,
      oceanRegions: this.indexValue?.document.ocean.regions.length ?? 0,
      requests: this.requests,
      retries: this.retries,
      cacheHits: this.cacheHits,
      pending: this.pending ? 1 : 0,
      failures: this.failures,
      residentBytes: this.residentBytes
    } as const;
  }
}

export function validateLiveEnvironmentManifest(document: LiveEnvironmentManifestDocument): void {
  if (
    document.schemaVersion !== 1 ||
    !document.revision?.trim() ||
    !validTimestamp(document.generatedAt) ||
    !Array.isArray(document.weather?.regions) ||
    !Array.isArray(document.ocean?.regions) ||
    document.weather.regions.length + document.ocean.regions.length > MAXIMUM_REGIONS
  ) {
    throw new Error("Live environment manifest is invalid or exceeds its region budget.");
  }
  const ids = new Set<string>();
  for (const region of [...document.weather.regions, ...document.ocean.regions]) {
    validateRegion(region);
    if (ids.has(region.id)) throw new Error(`Duplicate live environment region ${region.id}.`);
    ids.add(region.id);
  }
  for (const region of document.weather.regions) {
    if (
      !region.provider?.trim() ||
      !region.satellite?.trim() ||
      !region.product?.trim() ||
      !validTimestamp(region.validTime) ||
      !validTimestamp(region.updateTime) ||
      !(region.resolutionDegrees > 0) ||
      !Array.isArray(region.physicalFields) ||
      !region.physicalFields.length ||
      region.physicalFields.some((field: unknown) => typeof field !== "string" || !field.trim())
    ) {
      throw new Error(`Weather region ${region.id} metadata is invalid.`);
    }
  }
  for (const region of document.ocean.regions) {
    if (!region.colour && !region.waves && !region.currents)
      throw new Error(`Ocean region ${region.id} has no fields.`);
    for (const field of [region.colour, region.waves, region.currents]) {
      if (!field) continue;
      if (!field.dataset?.trim() || !validTimestamp(field.validTime) || !safeUrl(field.url)) {
        throw new Error(`Ocean region ${region.id} field metadata is invalid.`);
      }
    }
  }
}

export function coversBounds(
  [west, south, east, north]: LiveRegionBounds,
  latitude: number,
  longitude: number
): boolean {
  const normalized = normalizeLongitude(longitude);
  const longitudeCovered =
    west <= east
      ? normalized >= west && normalized <= east
      : normalized >= west || normalized <= east;
  return latitude >= south && latitude <= north && longitudeCovered;
}

export function edgeWeight(
  bounds: LiveRegionBounds,
  latitude: number,
  longitude: number,
  featherDegrees = 2
): number {
  if (!coversBounds(bounds, latitude, longitude)) return 0;
  const [west, south, east, north] = bounds;
  const normalized = normalizeLongitude(longitude);
  const longitudeSpan = west <= east ? east - west : 360 - west + east;
  const longitudeOffset = (((normalized - west + 360) % 360) + 360) % 360;
  const edge = Math.min(
    latitude - south,
    north - latitude,
    longitudeOffset,
    longitudeSpan - longitudeOffset
  );
  return Math.max(0.05, Math.min(1, edge / Math.max(0.1, featherDegrees)));
}

export function predictGeographicPositions(
  latitude: number,
  longitude: number,
  velocityEastMetersPerSecond: number,
  velocityNorthMetersPerSecond: number,
  horizonsSeconds: readonly number[] = [0, 300, 900, 1_800]
): readonly { latitude: number; longitude: number }[] {
  const longitudeScale = 111_320 * Math.max(0.05, Math.cos((latitude * Math.PI) / 180));
  return horizonsSeconds.map((seconds) => ({
    latitude: Math.max(
      -89.9,
      Math.min(89.9, latitude + (velocityNorthMetersPerSecond * seconds) / 111_132)
    ),
    longitude: normalizeLongitude(
      longitude + (velocityEastMetersPerSecond * seconds) / longitudeScale
    )
  }));
}

function validateRegion(region: LiveRegion): void {
  if (
    !region.id?.trim() ||
    region.bbox?.length !== 4 ||
    !validBounds(region.bbox) ||
    !region.provider?.trim() ||
    !safeUrl(region.url) ||
    !Number.isFinite(region.confidence) ||
    region.confidence < 0 ||
    region.confidence > 1 ||
    (region.estimatedBytes !== undefined &&
      (!Number.isFinite(region.estimatedBytes) || region.estimatedBytes < 0))
  ) {
    throw new Error(`Live environment region ${region.id || "<unknown>"} is invalid.`);
  }
}

function validBounds([west, south, east, north]: LiveRegionBounds): boolean {
  return (
    [west, south, east, north].every(Number.isFinite) &&
    west >= -180 &&
    west <= 180 &&
    east >= -180 &&
    east <= 180 &&
    south >= -90 &&
    north <= 90 &&
    south < north &&
    west !== east
  );
}

function safeUrl(value: string): boolean {
  if (!value?.trim() || /(?:password|secret|token|authorization)=/i.test(value)) return false;
  try {
    const parsed = new URL(value, "https://jet-legends.invalid/");
    const secretParameter = [...parsed.searchParams.keys()].some((key) =>
      /password|secret|token|authorization/i.test(key)
    );
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      !secretParameter
    );
  } catch {
    return false;
  }
}

function validTimestamp(value: string | undefined): value is string {
  return Boolean(value && Number.isFinite(Date.parse(value)));
}

function indexRegions<T extends LiveRegion>(
  buckets: Map<string, T[]>,
  regions: readonly T[]
): void {
  for (const region of regions) {
    const [west, south, east, north] = region.bbox;
    const longitudeRanges =
      west <= east
        ? ([[west, east]] as const)
        : ([
            [west, 180],
            [-180, east]
          ] as const);
    const southBucket = latitudeBucket(south);
    const northBucket = latitudeBucket(Math.min(89.999, north));
    for (let latitudeIndex = southBucket; latitudeIndex <= northBucket; latitudeIndex += 1) {
      for (const [rangeWest, rangeEast] of longitudeRanges) {
        const westBucket = longitudeBucket(rangeWest);
        const eastBucket = longitudeBucket(Math.min(179.999, rangeEast));
        for (let longitudeIndex = westBucket; longitudeIndex <= eastBucket; longitudeIndex += 1) {
          const key = `${latitudeIndex}:${longitudeIndex}`;
          const entries = buckets.get(key) ?? [];
          entries.push(region);
          buckets.set(key, entries);
        }
      }
    }
  }
}

function lookup<T extends LiveRegion>(
  buckets: Map<string, T[]>,
  latitude: number,
  longitude: number
): readonly T[] {
  const entries = buckets.get(`${latitudeBucket(latitude)}:${longitudeBucket(longitude)}`) ?? [];
  return entries.filter((region) => coversBounds(region.bbox, latitude, longitude));
}

function latitudeBucket(latitude: number): number {
  return Math.floor((Math.max(-90, Math.min(89.999, latitude)) + 90) / INDEX_STEP_DEGREES);
}

function longitudeBucket(longitude: number): number {
  return Math.floor((normalizeLongitude(longitude) + 180) / INDEX_STEP_DEGREES);
}

function normalizeLongitude(longitude: number): number {
  return ((longitude + 540) % 360) - 180;
}

function freezeManifest(
  document: LiveEnvironmentManifestDocument
): LiveEnvironmentManifestDocument {
  const weatherRegions = document.weather.regions.map((region) =>
    Object.freeze({
      ...region,
      bbox: Object.freeze([...region.bbox]) as LiveRegionBounds,
      physicalFields: Object.freeze([...region.physicalFields])
    })
  );
  const oceanRegions = document.ocean.regions.map((region) =>
    Object.freeze({
      ...region,
      bbox: Object.freeze([...region.bbox]) as LiveRegionBounds,
      ...(region.colour ? { colour: Object.freeze({ ...region.colour }) } : {}),
      ...(region.waves ? { waves: Object.freeze({ ...region.waves }) } : {}),
      ...(region.currents ? { currents: Object.freeze({ ...region.currents }) } : {})
    })
  );
  return Object.freeze({
    ...document,
    weather: Object.freeze({ regions: Object.freeze(weatherRegions) }),
    ocean: Object.freeze({ regions: Object.freeze(oceanRegions) })
  });
}
