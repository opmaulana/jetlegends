#!/usr/bin/env node
/* global console, process */
/**
 * Play Jet Legends with one command.
 *
 *   npm run play               production build at full frame rate (default)
 *   npm run play -- --dev      Vite dev server with hot reload
 *   npm run play -- --rebuild  force a fresh production build
 *
 * Installs dependencies when they are missing or the lockfile changed, builds
 * only when something the build reads changed since the last build (public/
 * is copied into every build, so an unconditional rebuild would be slow),
 * then serves the game and opens it in the browser. Ctrl+C stops it.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VITE = join(ROOT, "node_modules", "vite", "bin", "vite.js");
const INSTALL_STAMP = join(ROOT, "node_modules", ".play-installed");
const BUILD_STAMP = join(ROOT, "dist", ".play-build.json");
const args = new Set(process.argv.slice(2));

function run(command, commandArgs, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, { cwd: ROOT, stdio: "inherit", ...options });
    child.on("error", (error) => {
      console.error(`\n${command}: ${error.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => resolve(signal ? 1 : (code ?? 0)));
  });
}

function mtime(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** File count, total size and newest change under `path`, following symlinked folders once. */
function scan(path, totals = { files: 0, bytes: 0, newest: 0 }, seen = new Set()) {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    return totals;
  }
  if (stats.isDirectory()) {
    const real = realpathSync(path);
    if (seen.has(real)) return totals;
    seen.add(real);
    for (const entry of readdirSync(path)) scan(join(path, entry), totals, seen);
  } else {
    totals.files += 1;
    totals.bytes += stats.size;
    totals.newest = Math.max(totals.newest, stats.mtimeMs);
  }
  return totals;
}

/** Everything a production build reads, including VITE_ variables set in the shell. */
function buildFingerprint() {
  const inputs = [
    "src",
    "public",
    "index.html",
    "vite.config.ts",
    "package.json",
    "package-lock.json",
    ...readdirSync(ROOT).filter((name) => /^tsconfig.*\.json$/.test(name) || /^\.env/.test(name))
  ].sort();
  const environment = Object.keys(process.env)
    .filter((name) => name.startsWith("VITE_"))
    .sort()
    .map((name) => [name, process.env[name]]);
  return JSON.stringify({
    inputs: inputs.map((input) => [input, scan(join(ROOT, input))]),
    environment
  });
}

async function main() {
  process.chdir(ROOT);

  const lockfileChanged =
    Math.max(mtime("package.json"), mtime("package-lock.json")) >
    Math.max(mtime(join("node_modules", ".package-lock.json")), mtime(INSTALL_STAMP));
  if (!existsSync(VITE) || lockfileChanged) {
    console.log("\n▶ Installing dependencies…\n");
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const code = await run(npm, ["install", "--no-audit", "--no-fund"], {
      shell: process.platform === "win32"
    });
    if (code !== 0) process.exit(code);
    writeFileSync(INSTALL_STAMP, `${new Date().toISOString()}\n`);
  }

  if (!existsSync(join(ROOT, ".env"))) {
    console.log(
      "\nNo .env found: copy .env.example to .env and set VITE_CESIUM_ION_TOKEN for Cesium terrain, imagery and buildings."
    );
  }

  let mode = ["preview"];
  if (args.has("--dev")) {
    mode = [];
  } else {
    const fingerprint = buildFingerprint();
    let built = "";
    try {
      built = readFileSync(BUILD_STAMP, "utf8");
    } catch {
      // No build yet.
    }
    if (args.has("--rebuild") || built !== fingerprint) {
      console.log("\n▶ Building the game (only when something changed since the last build)…\n");
      const code = await run(process.execPath, [VITE, "build"]);
      if (code !== 0) process.exit(code);
      writeFileSync(BUILD_STAMP, fingerprint);
    } else {
      console.log("\n▶ Nothing changed since the last build.");
    }
  }

  console.log("\n▶ Opening Jet Legends in your browser. Press Ctrl+C here to stop.\n");
  // The terminal delivers Ctrl+C to the server too; wait for it to exit.
  process.on("SIGINT", () => {});
  process.exit(await run(process.execPath, [VITE, ...mode, "--open"]));
}

main();
