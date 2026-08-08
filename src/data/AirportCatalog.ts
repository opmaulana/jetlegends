import type { RealAirportSite } from "../world/airport/AirportRegistry";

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

export function airportMatchesQuery(airport: AirportCatalogEntry, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return `${airport.iata} ${airport.icao} ${airport.name} ${airport.municipality} ${airport.country}`
    .toLocaleLowerCase()
    .includes(needle);
}

export function airportSearchRank(airport: AirportCatalogEntry, query: string): number {
  const needle = query.trim().toLocaleLowerCase();
  const iata = airport.iata.toLocaleLowerCase();
  const icao = airport.icao.toLocaleLowerCase();
  const city = airport.municipality.toLocaleLowerCase();
  const name = airport.name.toLocaleLowerCase();
  if (iata === needle) return 0;
  if (icao === needle) return 1;
  if (iata.startsWith(needle) || icao.startsWith(needle)) return 2;
  if (city === needle) return 3;
  if (city.startsWith(needle)) return 4;
  if (name.startsWith(needle)) return 5;
  return airport.scheduled ? 6 : 7;
}

export function loadAirportCatalog(): Promise<AirportCatalog> {
  pendingCatalog ??= fetch("/data/airports.json").then(async (response) => {
    if (!response.ok) throw new Error(`Airport catalog failed: ${response.status}`);
    return response.json() as Promise<AirportCatalog>;
  });
  return pendingCatalog;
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
