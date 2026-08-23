/**
 * Materialize the certified Stage 2D-A corridor into a runtime object cache.
 *
 * Stage 2D-A deliberately threw its output away: certifying ten units at once
 * would otherwise have filled the disk, so it retained digests instead of bytes.
 * In the default c1 path every object is compared with the Stage 2D-A digest.
 * The explicit c2 path derives a new immutable U1 revision from the same verified
 * local source and address set; it validates envelopes, deterministic overlaps,
 * and zero network access. Certified c1 road digests still apply because U1 does
 * not change road bytes; c1 building digests do not pretend to certify changed
 * c2 building bytes.
 *
 * Two properties matter:
 *
 *  - CANONICAL. Ten physical compilation units overlap by construction. The
 *    runtime must never learn that "Channel-West" exists, so overlapping
 *    addresses are reduced to one authoritative object per revision/kind/z/x/y
 *    and byte identity is re-asserted across units. C1 additionally matches the
 *    Stage 2D-A digest oracle; c2 keeps that road oracle and gets its own derived
 *    building revision and manifest.
 *  - RESUMABLE. A unit already materialized and verified is skipped, so a
 *    30-minute corridor build survives an interruption.
 */
import { PlanetaryTileCompiler } from "./planetary-tile-compiler.mjs";
import { OvertureSourceReader } from "./overture-source.mjs";
import { OvertureStacCatalog } from "./overture-stac.mjs";
import { composeWorldRevision } from "./world-revision.mjs";
import { sha256 } from "./object-store.mjs";
import { validateSemanticTileBytes } from "./jlst.mjs";
import {
  assertMaterializedEnvelope,
  canPublishMaterialization,
  canSkipMaterializationUnit,
  normalizeMaterializationState,
  publishedMaterializationDisposition,
  recordMaterializationUnit,
  requiresCertifiedDigest,
  unverifiedMaterializationUnits
} from "./materialization-policy.mjs";
/* global URL, Buffer */
import { mkdir, readFile, writeFile, rename, stat } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import console from "node:console";

// fileURLToPath, not `.pathname`: the repository path contains spaces, which a
// raw URL pathname percent-encodes into a directory that does not exist.
const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const stamp = () => new Date().toISOString().slice(11, 19);
const log = (m) => console.log(`[${stamp()}] ${m}`);

function parseArgs(argv) {
  const out = { only: null, force: false, compilerVersion: null };
  for (const arg of argv) {
    if (arg.startsWith("--only=")) out.only = arg.slice(7).split(",");
    else if (arg === "--force") out.force = true;
    else if (arg.startsWith("--cache=")) out.cache = arg.slice(8);
    else if (arg.startsWith("--out=")) out.out = arg.slice(6);
    else if (arg.startsWith("--compiler-version=")) out.compilerVersion = arg.slice(19);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const CACHE = resolve(args.cache ?? join(ROOT, "tmp", "world-source-cache"));
const OUT_ROOT = resolve(args.out ?? join(ROOT, "tmp", "world-runtime-cache"));
const SCRATCH = join(ROOT, "tmp", "world-scratch");

const units = JSON.parse(await readFile(join(ROOT, "scripts/world/data/2d-a-units.json"), "utf8"));
const oracle = JSON.parse(
  await readFile(join(ROOT, "scripts/world/data/2d-a-certified-digests.json"), "utf8")
);
const compilerVersion = args.compilerVersion ?? units.compilerVersion;
if (![units.compilerVersion, "c2"].includes(compilerVersion)) {
  console.error(`Unsupported materialization compiler ${compilerVersion}; expected c1 or c2.`);
  process.exit(2);
}
const certifiedBytes = compilerVersion === units.compilerVersion;
const worldRevision = composeWorldRevision({
  overtureRelease: units.overtureRelease,
  compilerVersion
});
const OUT = join(OUT_ROOT, worldRevision);

let cacheManifest;
try {
  cacheManifest = JSON.parse(await readFile(join(CACHE, "manifest.json"), "utf8"));
} catch {
  console.error(`No verified source cache at ${CACHE}. Refusing to download.`);
  process.exit(2);
}
if (cacheManifest.release !== units.overtureRelease) {
  console.error(
    `Source cache is release ${cacheManifest.release}, corridor requires ${units.overtureRelease}.`
  );
  process.exit(2);
}
// A partially-evicted cache must fail loudly rather than quietly falling back to
// the network: an unnoticed remote read would invalidate the whole "0 network
// attempts" property this stage depends on.
const missingParts = [];
for (const part of cacheManifest.parts) {
  try {
    const info = await stat(part.localPath);
    if (info.size !== part.bytes) missingParts.push(`${part.localPath} (size ${info.size})`);
  } catch {
    missingParts.push(part.localPath);
  }
}
if (missingParts.length > 0) {
  console.error(`Source cache incomplete; ${missingParts.length} object(s) missing or truncated:`);
  for (const m of missingParts) console.error(`  ${m}`);
  console.error("Stage 3A must not re-acquire source. Resolve explicitly before continuing.");
  process.exit(2);
}

log(`revision ${worldRevision}`);
log(
  `byte authority ${
    certifiedBytes ? "Stage 2D-A c1 digests" : "derived c2/U1 buildings + Stage 2D-A road digests"
  }`
);
log(`source cache ${CACHE} (${cacheManifest.parts.length} verified objects)`);
log(`runtime cache ${OUT}`);

const stac = new OvertureStacCatalog({
  cacheDir: join(SCRATCH, "stac-cache"),
  logger: { warn: (m) => log(`warn: ${m}`) }
});

function objectPath(kind, z, x, y) {
  return join(OUT, "objects", kind, String(z), String(x), `${y}.jlst`);
}

async function writeObject(kind, address, bytes) {
  const target = objectPath(kind, address.z, address.x, address.y);
  await mkdir(dirname(target), { recursive: true });
  const staging = `${target}.staging`;
  await writeFile(staging, bytes);
  await rename(staging, target);
}

const stateFile = join(OUT, "materialization-state.json");
let state = normalizeMaterializationState(undefined);
if (!args.force) {
  try {
    state = normalizeMaterializationState(JSON.parse(await readFile(stateFile, "utf8")));
  } catch {
    /* first run */
  }
}
let runtimeManifestExists = false;
try {
  await stat(join(OUT, "runtime-manifest.json"));
  runtimeManifestExists = true;
} catch {
  /* unpublished revision */
}
try {
  const disposition = publishedMaterializationDisposition({
    manifestExists: runtimeManifestExists,
    force: args.force,
    state,
    unitNames: units.units.map((unit) => unit.name)
  });
  if (disposition === "sealed") {
    log(`revision ${worldRevision} is already published and immutable; no files changed`);
    process.exit(0);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
async function saveState() {
  await mkdir(OUT, { recursive: true });
  const stagingState = `${stateFile}.staging`;
  await writeFile(stagingState, JSON.stringify(state), "utf8");
  await rename(stagingState, stateFile);
}

const failures = [];
const overlapChecks = { compared: 0, identical: 0, conflicting: [] };
let totalBytes = 0;
let objectsWritten = 0;
let networkAttempts = 0;

const selected = units.units.filter((u) => !args.only || args.only.includes(u.name));

for (const unit of selected) {
  if (canSkipMaterializationUnit(state, unit.name) && !args.force) {
    log(`unit ${unit.name}: already materialized (${state.units[unit.name].objects} objects)`);
    continue;
  }
  const unitErrors = [];
  const failUnit = (message) => {
    unitErrors.push(message);
    failures.push(message);
  };
  const networkBefore = networkAttempts;
  const targets = unit.targets.map((key) => {
    const [x, y] = key.split("/").map(Number);
    return { z: units.zoom, x, y };
  });
  log(`unit ${unit.name}: compiling ${targets.length} target tiles`);
  const t0 = Date.now();

  const reader = new OvertureSourceReader({
    release: units.overtureRelease,
    mode: "local-cache",
    localCacheDir: CACHE,
    localCacheManifest: cacheManifest,
    scratchDir: SCRATCH
  });
  const compiler = new PlanetaryTileCompiler({
    release: units.overtureRelease,
    worldRevision,
    compilerVersion,
    reader,
    stac,
    scratchDir: SCRATCH,
    logger: { warn: (m) => log(`    warn: ${m}`), log: () => {} }
  });

  const { tiles, report } = await compiler.compileCluster({
    targets,
    kinds: ["roads", "buildings"]
  });
  networkAttempts += reader.metrics?.networkAttempts ?? 0;

  let unitObjects = 0;
  for (const tile of tiles) {
    const key = `${tile.kind}:${tile.address.z}/${tile.address.x}/${tile.address.y}`;
    const certified = oracle.objects[key];
    if (!certified) {
      failUnit(`${unit.name}: ${key} was not certified by 2D-A`);
      continue;
    }
    const digest = tile.digest ?? sha256(tile.bytes);
    if (
      requiresCertifiedDigest(compilerVersion, units.compilerVersion, tile.kind) &&
      digest !== certified
    ) {
      failUnit(
        `${unit.name}: ${key} digest ${digest.slice(0, 12)} != certified ${certified.slice(0, 12)}`
      );
      continue;
    }
    // The object must also be a valid tile for its own address, so a digest
    // match can never certify bytes the runtime would then refuse to decode.
    try {
      const envelope = validateSemanticTileBytes(tile.bytes, {
        kind: tile.kind,
        ...tile.address
      });
      assertMaterializedEnvelope(envelope, { compilerVersion, kind: tile.kind });
    } catch (error) {
      failUnit(
        `${unit.name}: ${key} failed envelope validation: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      continue;
    }

    const prior = state.canonical[key];
    if (prior) {
      overlapChecks.compared += 1;
      if (prior.digest === digest) overlapChecks.identical += 1;
      else {
        overlapChecks.conflicting.push({ key, a: prior.unit, b: unit.name });
        failUnit(`${unit.name}: ${key} conflicts with canonical unit ${prior.unit}`);
      }
      continue; // canonical object already written; units must not fight over it
    }
    await writeObject(tile.kind, tile.address, tile.bytes);
    state.canonical[key] = { digest, bytes: tile.bytes.byteLength, unit: unit.name };
    totalBytes += tile.bytes.byteLength;
    objectsWritten += 1;
    unitObjects += 1;
  }

  const unitNetworkAttempts = networkAttempts - networkBefore;
  if (unitNetworkAttempts !== 0) {
    failUnit(`${unit.name}: attempted ${unitNetworkAttempts} source network request(s)`);
  }

  const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
  const unitState = recordMaterializationUnit(
    state,
    unit.name,
    {
      targets: targets.length,
      objects: tiles.length,
      written: unitObjects,
      seconds,
      ferry: report?.subtypes?.water ?? 0,
      peakRssMb: Math.round(process.memoryUsage().rss / 1048576)
    },
    unitErrors
  );
  await saveState();
  log(
    `unit ${unit.name}: ${unitState.verified ? "verified" : "FAILED"} ` +
      `${tiles.length} objects (${unitObjects} new) in ${seconds}s ferry=${unitState.ferry}`
  );
}

console.log("\n=== MATERIALIZATION ===");
const canonicalKeys = Object.keys(state.canonical);
const addresses = new Set(canonicalKeys.map((k) => k.split(":")[1]));
const roads = canonicalKeys.filter((k) => k.startsWith("roads:")).length;
const buildings = canonicalKeys.filter((k) => k.startsWith("buildings:")).length;
const cachedBytes = Object.values(state.canonical).reduce((s, v) => s + v.bytes, 0);
console.log(`canonical objects   ${canonicalKeys.length}`);
console.log(`  roads             ${roads}`);
console.log(`  buildings         ${buildings}`);
console.log(`distinct addresses  ${addresses.size}`);
console.log(`total JLST bytes    ${cachedBytes} (${(cachedBytes / 1048576).toFixed(1)} MiB)`);
console.log(
  `objects written     ${objectsWritten} (${(totalBytes / 1048576).toFixed(1)} MiB this run)`
);
console.log(`overlap comparisons ${overlapChecks.compared} identical=${overlapChecks.identical}`);
console.log(`source network      ${networkAttempts} attempt(s)`);

const check = (label, ok, detail = "") => {
  if (!ok) failures.push(label);
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${detail ? `  ${detail}` : ""}`);
};
console.log("\n=== GATES ===");
check(
  "canonical object set == 2D-A certified set",
  canonicalKeys.length === Object.keys(oracle.objects).length,
  `${canonicalKeys.length} vs ${Object.keys(oracle.objects).length}`
);
check(
  "overlapping addresses byte-identical",
  overlapChecks.conflicting.length === 0,
  `${overlapChecks.conflicting.length} conflicts`
);
check("zero source network attempts", networkAttempts === 0, `${networkAttempts}`);
check(
  "every address has both kinds",
  roads === buildings && roads === addresses.size,
  `roads=${roads} buildings=${buildings} addr=${addresses.size}`
);
const unverifiedUnits = unverifiedMaterializationUnits(
  state,
  units.units.map((unit) => unit.name)
);
check(
  "every compilation unit verified",
  unverifiedUnits.length === 0,
  unverifiedUnits.length > 0 ? unverifiedUnits.join(", ") : ""
);

const publishable = canPublishMaterialization({
  state,
  unitNames: units.units.map((unit) => unit.name),
  failures,
  canonicalObjects: canonicalKeys.length,
  expectedObjects: Object.keys(oracle.objects).length,
  roads,
  buildings,
  addresses: addresses.size,
  networkAttempts
});

// The manifest is the runtime's entry point. It deliberately carries no unit
// names: which physical compilation unit produced an object is a compiler fact
// the client must never be able to observe.
const manifest = {
  formatVersion: 1,
  worldRevision,
  overtureRelease: units.overtureRelease,
  compilerVersion,
  ...(compilerVersion === "c2" ? { urbanCompilerVersion: "u1" } : {}),
  zoom: units.zoom,
  generatedAt: new Date().toISOString(),
  objects: canonicalKeys.length,
  addresses: addresses.size,
  bytes: cachedBytes,
  ready: Object.fromEntries([...addresses].map((a) => [a, { roads: true, buildings: true }]))
};
manifest.digest = sha256(Buffer.from(JSON.stringify(manifest.ready)));
const manifestPath = join(OUT, "runtime-manifest.json");
if (publishable) {
  const stagingManifest = `${manifestPath}.staging`;
  await writeFile(stagingManifest, JSON.stringify(manifest), "utf8");
  await rename(stagingManifest, manifestPath);
  console.log(`\nruntime manifest  ${manifestPath}`);
  console.log(`manifest digest   ${manifest.digest}`);
} else {
  console.log(`\nruntime manifest  NOT PUBLISHED (${manifestPath})`);
}
console.log(`world revision    ${worldRevision}`);
console.log(`overture release  ${units.overtureRelease}`);

console.log(
  publishable ? "\nMATERIALIZATION: PASS" : `\nMATERIALIZATION: FAIL (${failures.length})`
);
for (const f of failures.slice(0, 30)) console.log(`  - ${f}`);
process.exitCode = publishable ? 0 : 1;
