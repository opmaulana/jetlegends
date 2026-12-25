/**
 * Architecture gates: structural rules that keep the frame cheap.
 *
 * Each rule names an approach that cost this game its frame rate (see
 * docs/PERFORMANCE_ROOT_CAUSES.md) and fails the build if it comes back.
 * Exceptions are listed by file with a hard count and the reason they are
 * acceptable, so a new use has to be argued for here rather than slipping in.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");
const SOURCE = join(ROOT, "src");

function sourceFiles(directory = SOURCE): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts") ? [path] : [];
  });
}

/** Source without comments, so prose about a pattern never trips its rule. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

const repoPath = (path: string) => relative(ROOT, path).split("\\").join("/");

interface Exception {
  count: number;
  reason: string;
}

interface Rule {
  name: string;
  why: string;
  pattern: RegExp;
  allowed: Record<string, Exception>;
}

const RULES: Rule[] = [
  {
    name: "terrain-classification primitives",
    why:
      "Ground(Polyline)Primitives are volumes spanning Cesium's approximate terrain heights, " +
      "drawn without depth test in extra passes every frame. Paint the feature into a " +
      "worker raster (WorkerRasterImageryProvider) instead.",
    pattern:
      /\bnew\s+(?:GroundPrimitive|GroundPolylinePrimitive|ClassificationPrimitive)\s*\(|\.groundPrimitives\.add\s*\(/g,
    allowed: {}
  },
  {
    name: "ground-clamped entities",
    why: "Entity clampToGround/classificationType become ground primitives under the hood.",
    pattern: /\bclampToGround\s*:\s*true|\bclassificationType\s*:/g,
    allowed: {
      "src/cesium/CesiumAirportLayer.ts": {
        count: 2,
        reason:
          "one draped centreline per unsurveyed runway, thin, at most 14 airports resident; " +
          "surveyed runways draw straight graded lines"
      }
    }
  },
  {
    name: "per-point Cesium terrain picks",
    why:
      "globe.getHeight ray-tests every triangle of a terrain tile on the render thread " +
      "(about 0.3 ms a call). Sample the TerrainElevationService grids instead.",
    pattern: /\bglobe\??\.getHeight\s*\(/g,
    allowed: {
      "src/cesium/CesiumFlightViewer.ts": {
        count: 2,
        reason:
          "the aircraft ground sampler's fallback, used only before the first grid under " +
          "the aircraft lands or without a semantic world"
      }
    }
  },
  {
    name: "synchronous render-pass height samples",
    why: "scene.sampleHeight renders a pick pass on the spot.",
    pattern: /\.sampleHeight\s*\(/g,
    allowed: {
      "src/cesium/CesiumFlightViewer.ts": {
        count: 1,
        reason:
          "ground under the aircraft on photorealistic tiles (whose surface no terrain grid " +
          "has), at most one pass per frame"
      }
    }
  },
  {
    name: "terrain-tracking height references",
    why:
      "Clamped billboards, points and labels re-query terrain as tiles stream and keep " +
      "scene-wide listeners alive per instance. Bake heights from the elevation service.",
    pattern: /HeightReference\.(?:CLAMP|RELATIVE)_TO_(?:GROUND|TERRAIN|3D_TILE)/g,
    allowed: {
      "src/cesium/CesiumAirportLayer.ts": {
        count: 1,
        reason: "two threshold designator labels per unsurveyed runway"
      }
    }
  }
];

describe("architecture gates: no terrain-coupled rendering on the render thread", () => {
  const files = sourceFiles().map((path) => ({ path: repoPath(path), code: code(path) }));

  for (const rule of RULES) {
    it(`${rule.name} stay within their argued exceptions`, () => {
      const violations: string[] = [];
      for (const file of files) {
        const count = file.code.match(rule.pattern)?.length ?? 0;
        const allowed = rule.allowed[file.path]?.count ?? 0;
        if (count > allowed) {
          violations.push(
            `${file.path}: ${count} use(s) of ${rule.name}, ${allowed} allowed. ${rule.why}`
          );
        }
      }
      expect(violations).toEqual([]);
      // Keep the exception list honest: an exception nobody uses any more is removed.
      for (const [path, exception] of Object.entries(rule.allowed)) {
        const file = files.find((candidate) => candidate.path === path);
        expect(file, `${path} listed for ${rule.name} but missing`).toBeDefined();
        expect(
          file!.code.match(rule.pattern)?.length ?? 0,
          `${path}: ${rule.name} exception (${exception.reason}) no longer fully used`
        ).toBe(exception.count);
      }
    });
  }
});

/**
 * Value imports of a module: static, re-exports, side-effect and dynamic.
 * `import type` and all-`type` named lists are erased by TypeScript and skipped.
 */
function valueImports(source: string): string[] {
  const specifiers: string[] = [];
  const declarations =
    /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([^'";]*?)\s*from\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(declarations)) {
    if (match[1]) continue;
    const clause = match[2].trim();
    const named = /^\{([\s\S]*)\}$/.exec(clause);
    if (named) {
      const names = named[1]
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
      if (names.length > 0 && names.every((name) => name.startsWith("type "))) continue;
    }
    specifiers.push(match[3]);
  }
  for (const match of source.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveModule(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${repoPath(from)}: cannot resolve ${specifier}`);
}

function importGraph(entry: string): { modules: string[]; packages: Map<string, string> } {
  const seen = new Set<string>();
  const packages = new Map<string, string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of valueImports(code(file))) {
      if (specifier.startsWith(".")) stack.push(resolveModule(file, specifier));
      else packages.set(specifier, repoPath(file));
    }
  }
  return { modules: [...seen].map(repoPath).sort(), packages };
}

/**
 * Every module worker, and the packages its bundle may contain. Workers load
 * as separate bundles: a barrel or a render-side module in their graph drags
 * in code that may touch the DOM at import time and break the worker outright.
 */
const WORKERS: Record<string, { packages: string[]; reason?: string }> = {
  "src/world/worker/world.worker.ts": { packages: [] },
  "src/world/buildings/buildingWorld.worker.ts": {
    packages: ["three"],
    reason: "procedural massing uses three's geometry math and footprint triangulation"
  }
};

describe("architecture gates: worker bundles stay worker-safe", () => {
  it("lists every module worker in the repository", () => {
    const workers = sourceFiles()
      .filter((path) => path.endsWith(".worker.ts"))
      .map(repoPath)
      .sort();
    expect(workers).toEqual(Object.keys(WORKERS).sort());
  });

  for (const [entry, policy] of Object.entries(WORKERS)) {
    it(`${entry} imports only world modules, directly, with its allowed packages`, () => {
      const graph = importGraph(join(ROOT, entry));
      const outsideWorld = graph.modules.filter((path) => !path.startsWith("src/world/"));
      const barrels = graph.modules.filter((path) => /\/index\.tsx?$/.test(path));
      const packages = [...graph.packages.keys()].sort();
      expect(outsideWorld, "worker graph reaches render-side modules").toEqual([]);
      expect(barrels, "worker graph imports a barrel; import the module directly").toEqual([]);
      expect(packages, policy.reason ?? "workers bundle no packages").toEqual(
        [...policy.packages].sort()
      );
      const domAccess = graph.modules.filter((path) =>
        /\b(?:document|window)\s*\./.test(code(join(ROOT, path)))
      );
      expect(domAccess, "worker graph touches the DOM").toEqual([]);
    });
  }
});
