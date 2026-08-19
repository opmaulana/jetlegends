#!/usr/bin/env node
/**
 * world:plan-source-acquisition — inspection only. Downloads no payload bytes.
 *
 * Produces an immutable, hashed acquisition plan for a set of bounded
 * compilation units. The plan names exact source object keys and nothing else:
 * `world:acquire-source-plan` fetches precisely that list and performs no
 * discovery of its own, so an approved plan cannot silently widen into a theme
 * or country mirror.
 *
 * Units are DISTINCT-unioned. Adding per-unit missing counts overstates the cost
 * because neighbouring units share source objects heavily.
 *
 *   npm run world:plan-source-acquisition -- \
 *     --out=tmp/world-plans/2d-a.json \
 *     --region="London:-0.52,51.39,0.05,51.55" \
 *     --region="Channel:0.05,50.90,1.45,51.50"
 *
 * Content-Length and ETag come from HEAD requests (s3api head-object), so exact
 * byte totals are known before committing to a download.
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import process from "node:process";
import console from "node:console";

import { OvertureStacCatalog } from "./overture-stac.mjs";
import { SOURCE_SELECTIONS } from "./overture-source.mjs";

const HALO = 0.02;
const BUCKET = "overturemaps-us-west-2";

function options(name) {
  return process.argv.filter((a) => a.startsWith(`--${name}=`)).map((a) => a.slice(name.length + 3));
}
function option(name, fallback) {
  const hit = options(name)[0];
  return hit ?? fallback;
}

function parseRegion(spec) {
  const [name, box] = spec.split(":");
  const [west, south, east, north] = String(box).split(",").map(Number);
  if (!name || [west, south, east, north].some((n) => !Number.isFinite(n))) {
    throw new Error(`--region must be "name:west,south,east,north" (got "${spec}")`);
  }
  return { name, west, south, east, north };
}

/** HEAD only: exact size and ETag without transferring the object. */
function headObject(uri) {
  const key = uri.replace(`s3://${BUCKET}/`, "");
  const out = spawnSync(
    "aws",
    ["s3api", "head-object", "--bucket", BUCKET, "--key", key, "--no-sign-request",
     "--region", "us-west-2", "--output", "json"],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }
  );
  if (out.status !== 0) return { contentLength: null, etag: null, error: out.stderr?.trim().slice(0, 200) };
  try {
    const json = JSON.parse(out.stdout);
    return { contentLength: json.ContentLength ?? null, etag: json.ETag ?? null };
  } catch {
    return { contentLength: null, etag: null, error: "unparseable head-object response" };
  }
}

async function main() {
  const regions = options("region").map(parseRegion);
  if (regions.length === 0) throw new Error("at least one --region is required");
  const cacheDir = resolve(option("cache", "tmp/world-source-cache"));
  const outPath = resolve(option("out", "tmp/world-plans/plan.json"));

  const manifest = JSON.parse(await readFile(`${cacheDir}/manifest.json`, "utf8"));
  const cached = new Set((manifest.parts ?? []).map((p) => p.sourceUri));
  const release = option("release", manifest.release);
  if (!release || release === "latest") throw new Error("a concrete --release is required");

  const stac = new OvertureStacCatalog({
    cacheDir: `${cacheDir}/../world-scratch/stac-cache`,
    logger: { warn: (m) => console.log(`note: ${m}`) }
  });

  // uri -> { selection, theme, type, requiredBy[] }
  const required = new Map();
  for (const region of regions) {
    const bounds = {
      west: region.west - HALO, east: region.east + HALO,
      south: region.south - HALO, north: region.north + HALO
    };
    for (const [selection, spec] of Object.entries(SOURCE_SELECTIONS)) {
      const sel = await stac.selectAssets({ release, theme: spec.theme, type: spec.type, bounds });
      for (const uri of sel.uris) {
        const entry = required.get(uri) ?? {
          uri, selection, theme: spec.theme, type: spec.type, requiredBy: []
        };
        if (!entry.requiredBy.includes(region.name)) entry.requiredBy.push(region.name);
        required.set(uri, entry);
      }
    }
  }

  const entries = [...required.values()].sort((a, b) => a.uri.localeCompare(b.uri));
  const missing = entries.filter((e) => !cached.has(e.uri));
  console.log(`release ${release}`);
  console.log(`regions ${regions.map((r) => r.name).join(", ")}`);
  console.log(`cache   ${cacheDir} (${cached.size} objects)\n`);
  console.log(`HEAD-ing ${missing.length} missing objects for exact sizes...`);
  let exactBytes = 0;
  for (const entry of missing) {
    const head = headObject(entry.uri);
    entry.contentLength = head.contentLength;
    entry.etag = head.etag;
    if (head.error) entry.headError = head.error;
    if (typeof head.contentLength === "number") exactBytes += head.contentLength;
  }

  console.log(`\n=== ACQUISITION PLAN ===`);
  console.log(`${"theme/type".padEnd(30)}${"MB".padEnd(9)}${"requiredBy".padEnd(34)}object`);
  for (const e of missing) {
    const mb = typeof e.contentLength === "number" ? (e.contentLength / 1048576).toFixed(0) : "?";
    console.log(
      `${`${e.theme}/${e.type}`.padEnd(30)}${mb.padEnd(9)}${e.requiredBy.join("+").padEnd(34)}` +
      `${e.uri.split("/").pop().slice(0, 28)}`
    );
  }

  const byTheme = {};
  for (const e of missing) {
    const k = `${e.theme}/${e.type}`;
    byTheme[k] = byTheme[k] ?? { count: 0, bytes: 0 };
    byTheme[k].count += 1;
    byTheme[k].bytes += e.contentLength ?? 0;
  }
  console.log(`\n${"theme/type".padEnd(30)}${"objects".padEnd(10)}MB`);
  for (const [k, v] of Object.entries(byTheme)) {
    console.log(`${k.padEnd(30)}${String(v.count).padEnd(10)}${(v.bytes / 1048576).toFixed(0)}`);
  }

  const shared = entries.filter((e) => e.requiredBy.length > 1).length;
  console.log(`\nrequired distinct objects  ${entries.length}`);
  console.log(`cached distinct objects    ${entries.length - missing.length}`);
  console.log(`missing distinct objects   ${missing.length}`);
  console.log(`shared by >1 unit          ${shared}`);
  console.log(`EXACT missing bytes        ${exactBytes} (${(exactBytes / 1073741824).toFixed(2)} GB)`);

  const plan = {
    planVersion: 1,
    createdAt: new Date().toISOString(),
    release,
    regions,
    cacheDir,
    requiredDistinct: entries.length,
    cachedDistinct: entries.length - missing.length,
    missingDistinct: missing.length,
    exactMissingBytes: exactBytes,
    objects: missing.map((e) => ({
      sourceUri: e.uri, selection: e.selection, theme: e.theme, type: e.type,
      contentLength: e.contentLength, etag: e.etag, requiredBy: e.requiredBy
    }))
  };
  // Digest covers exactly what will be fetched, so apply can refuse a mutated plan.
  plan.planDigest = createHash("sha256")
    .update(JSON.stringify(plan.objects.map((o) => [o.sourceUri, o.contentLength])))
    .digest("hex");

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  console.log(`\nplan written ${outPath}`);
  console.log(`planDigest   ${plan.planDigest}`);
  console.log(`\nNothing was downloaded. Apply with:`);
  console.log(`  npm run world:acquire-source-plan -- --plan=${outPath}`);
}

main().catch((error) => {
  console.error(`plan-source-acquisition: ${error.message}`);
  process.exitCode = 2;
});
