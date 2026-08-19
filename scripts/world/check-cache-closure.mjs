#!/usr/bin/env node
/**
 * world:check-cache-closure — inspection and planning only. Downloads nothing.
 *
 * Answers one question: would compiling this area require any source object that
 * is not already in the local cache?
 *
 * The question cannot be answered from the geographic extent of cached files.
 * Overture parts overlap, each theme partitions differently, and extent is not a
 * predictor: during Stage 2C a segment part advertising coverage to 6.25E was
 * cached, yet the eastward limit was set at 0.0879E by a *building* part. So
 * closure is decided by running the real source-selection logic and comparing
 * the exact selected object keys against the manifest.
 *
 *   npm run world:check-cache-closure -- \
 *     --release=2026-07-22.0 \
 *     --bbox=-0.52,51.39,0.04,51.51 \
 *     --cache=tmp/world-source-cache
 *
 *   npm run world:check-cache-closure -- --tiles=13/4085/2724,13/4086/2724
 *
 * Exit code is non-zero when the area is not cache-closed, so it composes into
 * scripts and CI.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import console from "node:console";

import { OvertureStacCatalog } from "./overture-stac.mjs";
import { SOURCE_SELECTIONS } from "./overture-source.mjs";
import { semanticTileBoundsFor, unionBounds } from "./tile-address.mjs";

const DEFAULT_HALO_DEGREES = 0.02;

function option(name, fallback) {
  const hit = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function parseBbox(value) {
  const parts = String(value).split(",").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error("--bbox must be west,south,east,north");
  }
  const [west, south, east, north] = parts;
  if (east <= west || north <= south) throw new Error("--bbox must have positive span");
  return { west, south, east, north };
}

function parseTiles(value) {
  const tiles = String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [z, x, y] = entry.split("/").map(Number);
      if (![z, x, y].every(Number.isInteger)) throw new Error(`invalid tile "${entry}"; expected z/x/y`);
      return { z, x, y };
    });
  if (tiles.length === 0) throw new Error("--tiles listed no tiles");
  return tiles;
}

async function main() {
  const cacheDir = resolve(option("cache", "tmp/world-source-cache"));
  const halo = Number(option("halo", DEFAULT_HALO_DEGREES));
  const bboxArg = option("bbox");
  const tilesArg = option("tiles");
  if (!bboxArg && !tilesArg) {
    throw new Error("one of --bbox=w,s,e,n or --tiles=z/x/y,... is required");
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(`${cacheDir}/manifest.json`, "utf8"));
  } catch {
    throw new Error(`no cache manifest at ${cacheDir}/manifest.json`);
  }
  const cached = new Set((manifest.parts ?? []).map((part) => part.sourceUri));
  const release = option("release", manifest.release);
  if (!release || release === "latest") throw new Error("a concrete --release is required");
  if (manifest.release && release !== manifest.release) {
    console.log(
      `note: cache holds release ${manifest.release}; checking ${release}. ` +
        `Objects from a different release never satisfy closure.`
    );
  }

  // Area under test, plus the halo the compiler actually queries with.
  const area = tilesArg
    ? unionBounds(parseTiles(tilesArg).map(semanticTileBoundsFor))
    : parseBbox(bboxArg);
  const query = {
    west: area.west - halo,
    east: area.east + halo,
    south: area.south - halo,
    north: area.north + halo
  };

  const stac = new OvertureStacCatalog({
    cacheDir: `${cacheDir}/../world-scratch/stac-cache`,
    logger: { warn: (message) => console.log(`note: ${message}`) }
  });

  console.log(`release ${release}`);
  console.log(`cache   ${cacheDir}  (${(manifest.parts ?? []).length} objects)`);
  console.log(
    `area    lon ${area.west.toFixed(4)}..${area.east.toFixed(4)}  ` +
      `lat ${area.south.toFixed(4)}..${area.north.toFixed(4)}  (+${halo} halo)\n`
  );

  const missing = [];
  let closed = true;
  for (const spec of Object.values(SOURCE_SELECTIONS)) {
    const selected = await stac.selectAssets({
      release,
      theme: spec.theme,
      type: spec.type,
      bounds: query
    });
    const absent = selected.uris.filter((uri) => !cached.has(uri));
    if (absent.length > 0) closed = false;
    missing.push(...absent.map((uri) => ({ selection: `${spec.theme}/${spec.type}`, uri })));
    console.log(`${spec.theme}/${spec.type}`);
    console.log(`  required ${selected.uris.length}`);
    console.log(`  cached   ${selected.uris.length - absent.length}`);
    console.log(`  missing  ${absent.length}`);
  }

  console.log(`\nCACHE-CLOSED: ${closed ? "YES" : "NO"}`);
  if (!closed) {
    console.log("\nmissing:");
    for (const entry of missing) console.log(`  ${entry.selection}  ${entry.uri}`);
  }
  process.exitCode = closed ? 0 : 1;
}

main().catch((error) => {
  console.error(`check-cache-closure: ${error.message}`);
  process.exitCode = 2;
});
