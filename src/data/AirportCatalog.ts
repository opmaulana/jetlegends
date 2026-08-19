import type { RealAirportSite } from "../world/airport/AirportRegistry";
import { haversineDistance } from "../world/GeoCoordinates";

export interface CatalogRunway {
  id: string;
  lengthM: number;
  widthM: number;
  surface: string;
  lighted: boolean;
  heading: number;
  leLat: number;
  leLon: number;
  heLat: number;
  heLon: number;
  leElevationM: number;
  heElevationM: number;
}

export interface AirportCatalogEntry {
  id: string;
  icao: string;
  iata: string;
  name: string;
  type: string;
  municipality: string;
  country: string;
  region: string;
  continent: string;
  latitude: number;
  longitude: number;
  elevationM: number;
  scheduled: boolean;
  scenic: boolean;
  runways: CatalogRunway[];
}

export interface AirportCatalog {
  source: string;
  sourceUrl: string;
  generatedAt: string;
  count: number;
  airports: AirportCatalogEntry[];
}

let pendingCatalog: Promise<AirportCatalog> | null = null;
const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

function searchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase();
}

export function countryDisplayName(country: string): string {
  const code = country.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) return regionNames.of(code) ?? country;
  return country;
}

export function airportMatchesQuery(airport: AirportCatalogEntry, query: string): boolean {
  const needle = searchText(query.trim());
  if (!needle) return true;
  return searchText([
    airport.iata,
    airport.icao,
    airport.name,
    airport.municipality,
    airport.country,
    countryDisplayName(airport.country),
    airport.region
  ].join(" ")).includes(needle);
}

/** True when `needle` appears in `haystack` at the start of a word. */
function matchesAtWordBoundary(haystack: string, needle: string): boolean {
  if (!needle) return false;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (at === 0 || !/[a-z0-9]/.test(haystack[at - 1])) return true;
  }
  return false;
}

/**
 * How likely an airport is to be the one a pilot meant, lowest first.
 *
 * Two entries can match a query equally well as text and still not be equally
 * plausible: "Heathrow" matches both London Heathrow and a turf strip of the
 * same name in Robinson, Texas. Relevance alone cannot separate them, and
 * ordering by text rules only sent departures to the wrong continent.
 */
function airportSignificance(airport: AirportCatalogEntry): number {
  const size =
    airport.type === "large_airport" ? 0 : airport.type === "medium_airport" ? 1 : 2;
  return size * 2 + (airport.scheduled ? 0 : 1);
}

/** Widest significance value, so a tier can never be outweighed by one. */
const SIGNIFICANCE_SPAN = 10;

/**
 * Rank a catalogue entry against a query. Lower sorts first.
 *
 * Composite: a relevance tier scaled by `SIGNIFICANCE_SPAN`, plus the entry's
 * significance as the tiebreak. The two are combined rather than compared in
 * sequence so the existing numeric comparator keeps working.
 *
 * Note that a name *prefix* and a name *word-boundary* match share one tier.
 * They are not meaningfully different relevance — "Heathrow" is exactly as much
 * the subject of "London Heathrow Airport" as of "Heathrow Airport" — and
 * separating them is what let an unscheduled turf strip outrank the busiest
 * airport in Europe for its own name.
 */
export function airportSearchRank(airport: AirportCatalogEntry, query: string): number {
  const needle = searchText(query.trim());
  const iata = searchText(airport.iata);
  const icao = searchText(airport.icao);
  const city = searchText(airport.municipality);
  const name = searchText(airport.name);
  const tier = (() => {
    if (iata === needle) return 0;
    if (icao === needle) return 1;
    if ((iata && iata.startsWith(needle)) || icao.startsWith(needle)) return 2;
    if (city === needle) return 3;
    if (city.startsWith(needle)) return 4;
    if (matchesAtWordBoundary(name, needle)) return 5;
    if (matchesAtWordBoundary(city, needle)) return 6;
    if (name.includes(needle) || city.includes(needle)) return 7;
    return 8;
  })();
  return tier * SIGNIFICANCE_SPAN + airportSignificance(airport);
}

export function loadAirportCatalog(): Promise<AirportCatalog> {
  pendingCatalog ??= fetch("/data/airports.json").then(async (response) => {
    if (!response.ok) throw new Error(`Airport catalog failed: ${response.status}`);
    return response.json() as Promise<AirportCatalog>;
  });
  return pendingCatalog;
}

export function nearestCatalogPlace(
  airports: readonly AirportCatalogEntry[],
  latitude: number,
  longitude: number
): { airport: AirportCatalogEntry | null; distanceMeters: number } {
  let nearest: AirportCatalogEntry | null = null;
  let distanceMeters = Number.POSITIVE_INFINITY;
  for (const airport of airports) {
    const distance = haversineDistance(
      { latitude, longitude, altitude: 0 },
      { latitude: airport.latitude, longitude: airport.longitude, altitude: 0 }
    );
    if (distance < distanceMeters) {
      nearest = airport;
      distanceMeters = distance;
    }
  }
  return { airport: nearest, distanceMeters };
}

export function catalogAirportToNav(airport: AirportCatalogEntry): RealAirportSite {
  const runway = airport.runways[0];
  return {
    id: airport.id,
    icao: airport.icao,
    iata: airport.iata,
    name: airport.name,
    geodetic: {
      latitude: airport.latitude,
      longitude: airport.longitude,
      altitude: airport.elevationM
    },
    headingRad: ((runway?.heading ?? 0) * Math.PI) / 180,
    runwayLengthMeters: runway?.lengthM ?? 1200,
    runwayWidthMeters: runway?.widthM ?? 30,
    runwayName: runway?.id ?? "RWY",
    glideslopeAngleDeg: 3,
    flatRadiusMeters: Math.max(900, (runway?.lengthM ?? 1200) * 0.62),
    blendRadiusMeters: Math.max(1500, (runway?.lengthM ?? 1200) * 0.9)
  };
}
