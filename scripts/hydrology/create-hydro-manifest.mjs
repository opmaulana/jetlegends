#!/usr/bin/env node
/* eslint-env node */
/* global console, process */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
}

const hydroRoot = resolve(option("hydro-root", ""));
const output = resolve(option("output", `${hydroRoot}/manifest.json`));
const release = option("release", "external-hydrology-v1");
if (!option("hydro-root")) throw new Error("--hydro-root is required.");

async function addresses(kind) {
  const root = resolve(hydroRoot, kind);
  const files = await filesBelow(root);
  return files
    .filter((path) => extname(path).toLowerCase() === ".json")
    .map((path) => relative(root, path).split(sep))
    .filter((parts) => parts.length === 3)
    .map(([z, x, file]) => ({ z: Number(z), x: Number(x), y: Number(file.slice(0, -5)) }))
    .filter((address) => [address.z, address.x, address.y].every(Number.isFinite))
    .sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y);
}

async function filesBelow(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map((entry) => {
    const child = resolve(path, entry.name);
    return entry.isDirectory() ? filesBelow(child) : [child];
  }))).flat();
}

const hydroRivers = await addresses("hydroRivers");
const hydroLakes = await addresses("hydroLakes");
if (!hydroRivers.length && !hydroLakes.length) throw new Error("No hydro tiles found.");
const reports = {};
for (const [name, file] of [["hydroRivers", "hydrorivers-import-report.json"], ["hydroLakes", "hydrolakes-import-report.json"]]) {
  try { reports[name] = JSON.parse(await readFile(resolve(hydroRoot, file), "utf8")); } catch { /* optional */ }
}
const levels = [...new Set([...hydroRivers, ...hydroLakes].map((address) => address.z))].sort((a, b) => a - b);
const generatedAt = new Date().toISOString();
const manifest = {
  schemaVersion: 1,
  tileFormatVersion: 1,
  overtureRelease: release,
  overtureSchemaVersion: "external-hydrology-v1",
  generatedAt,
  tileAddressing: "web-mercator-zxy",
  availableLevels: levels,
  themes: ["water"],
  roads: { template: "roads/{z}/{x}/{y}.json", format: "json" },
  buildings: { template: "buildings/{z}/{x}/{y}.json", format: "json" },
  ...(hydroRivers.length ? { hydroRivers: { template: "hydroRivers/{z}/{x}/{y}.json", format: "json" } } : {}),
  ...(hydroLakes.length ? { hydroLakes: { template: "hydroLakes/{z}/{x}/{y}.json", format: "json" } } : {}),
  tileIndex: { roads: [], buildings: [], hydroRivers, hydroLakes },
  attribution: ["HydroRIVERS / HydroSHEDS", "HydroLAKES / HydroSHEDS"],
  sourceAttribution: {
    HydroRIVERS: ["HydroRIVERS v1.0 / HydroSHEDS"],
    HydroLAKES: ["HydroLAKES v1.0 / HydroSHEDS"]
  },
  featureFlags: { roadGraph: false, buildingGraph: false, hydroGraph: hydroRivers.length > 0, hydroLakes: hydroLakes.length > 0 }
};
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile(resolve(dirname(output), "hydro-pack-report.json"), `${JSON.stringify({ generatedAt, output, tileCounts: { hydroRivers: hydroRivers.length, hydroLakes: hydroLakes.length }, levels, importReports: reports }, null, 2)}\n`);
console.log(JSON.stringify({ output, hydroRiverTiles: hydroRivers.length, hydroLakeTiles: hydroLakes.length, levels }));
