import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";

const [airportsPath, runwaysPath, outputPath = "public/data/airports.json"] = process.argv.slice(2);
if (!airportsPath || !runwaysPath) {
  throw new Error("Usage: node scripts/build-airport-catalog.mjs airports.csv runways.csv [output.json]");
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(value);
      value = "";
    } else if (ch === "\n") {
      row.push(value.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      value = "";
    } else value += ch;
  }
  if (value || row.length) {
    row.push(value);
    rows.push(row);
  }
  const headers = rows.shift();
  return rows.map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])));
}

const number = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const metres = (feet) => Math.round(number(feet) * 0.3048 * 10) / 10;
const compact = (value, digits = 5) => Math.round(number(value) * 10 ** digits) / 10 ** digits;

const scenicIata = new Set([
  "LUA", "PBH", "CVF", "BRR", "SAB", "SBH", "FNC", "ZQN", "BOB", "MLE",
  "INN", "GIB", "ASE", "TEX", "USH", "JNU", "NCE", "CPT", "SEZ", "PPT",
  "KOA", "OGG", "SPU", "JMK", "JTR", "NAP", "PSA", "BZO", "SZG", "EGE",
  "SUN", "JAC", "BZN", "ANC", "FAI", "YXY", "YVR", "YYC", "GRB", "HLE"
]);

const airportRows = parseCsv(await readFile(airportsPath, "utf8"));
const selected = new Map();
for (const row of airportRows) {
  const iata = row.iata_code?.trim().toUpperCase();
  if (row.type === "closed") continue;
  const ident = row.ident?.trim().toUpperCase();
  if (!ident) continue;
  selected.set(row.ident, {
    id: row.ident.toLowerCase(),
    icao: (row.icao_code || row.gps_code || ident).toUpperCase(),
    iata: iata?.length === 3 ? iata : "",
    name: row.name,
    type: row.type,
    municipality: row.municipality,
    country: row.iso_country,
    region: row.iso_region,
    continent: row.continent,
    latitude: compact(row.latitude_deg, 6),
    longitude: compact(row.longitude_deg, 6),
    elevationM: metres(row.elevation_ft),
    scheduled: row.scheduled_service === "yes",
    scenic: scenicIata.has(iata ?? ""),
    runways: []
  });
}

const runwayRows = parseCsv(await readFile(runwaysPath, "utf8"));
for (const row of runwayRows) {
  const airport = selected.get(row.airport_ident);
  if (!airport || row.closed === "1") continue;
  const lengthM = metres(row.length_ft);
  if (lengthM < 100) continue;
  const leHeading = compact(row.le_heading_degT, 2);
  const heHeading = compact(row.he_heading_degT, 2);
  const heading = leHeading || (heHeading ? (heHeading + 180) % 360 : 0);
  airport.runways.push({
    id: row.le_ident && row.he_ident ? `${row.le_ident}/${row.he_ident}` : row.le_ident || row.he_ident || "RWY",
    lengthM,
    widthM: Math.max(8, metres(row.width_ft)),
    surface: row.surface || "unknown",
    lighted: row.lighted === "1",
    heading,
    leLat: compact(row.le_latitude_deg || airport.latitude, 6),
    leLon: compact(row.le_longitude_deg || airport.longitude, 6),
    heLat: compact(row.he_latitude_deg || airport.latitude, 6),
    heLon: compact(row.he_longitude_deg || airport.longitude, 6),
    leElevationM: metres(row.le_elevation_ft || airport.elevationM / 0.3048),
    heElevationM: metres(row.he_elevation_ft || airport.elevationM / 0.3048)
  });
}

const typeRank = { large_airport: 0, medium_airport: 1, small_airport: 2, seaplane_base: 3, heliport: 4, balloonport: 5 };
const airports = [...selected.values()]
  .filter((airport) => airport.runways.length > 0)
  .map((airport) => ({
    ...airport,
    runways: airport.runways.sort((a, b) => b.lengthM - a.lengthM)
  }))
  .sort((a, b) =>
    Number(b.scenic) - Number(a.scenic) ||
    (typeRank[a.type] ?? 9) - (typeRank[b.type] ?? 9) ||
    Number(b.scheduled) - Number(a.scheduled) ||
    (a.iata || a.icao).localeCompare(b.iata || b.icao)
  );

const output = {
  source: "OurAirports public-domain airport and runway datasets",
  sourceUrl: "https://ourairports.com/data/",
  generatedAt: new Date().toISOString(),
  count: airports.length,
  airports
};
const resolved = resolve(outputPath);
await mkdir(resolve(resolved, ".."), { recursive: true });
await writeFile(resolved, JSON.stringify(output));
process.stdout.write(`Wrote ${airports.length} open runway-equipped airports to ${resolved}\n`);
process.stdout.write(`Lukla: ${airports.find((airport) => airport.iata === "LUA")?.name ?? "missing"}\n`);
