/**
 * Local development implementation of the global-addressable world service.
 *
 * The browser cannot read the gitignored runtime cache directly, and it must
 * never learn that the cache — or Overture source, or a compiler — exists at
 * all. This serves exactly the two production-facing operations the runtime
 * contract defines, over the same wire shapes a CDN deployment would use:
 *
 *   POST <base>/availability                    batch tile-state lookup
 *   GET  <base>/objects/<kind>/<z>/<x>/<y>.jlst immutable semantic object
 *   GET  <base>/manifest.json                   world identity + endpoints
 *
 * Nothing else is exposed. Every path component is parsed into an integer or a
 * member of a fixed kind set before it can reach the filesystem, so there is no
 * caller-supplied string in any resolved path and traversal is structurally
 * impossible rather than filtered. Raw GeoParquet, the source cache, source
 * credentials and absolute host paths are never reachable by any request.
 */
/* global URL, Buffer, console */
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const KINDS = new Set(["roads", "buildings"]);
const OBJECT_ROUTE = /^\/objects\/([a-z]+)\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.jlst$/;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(payload);
}

async function readBody(req, limitBytes = 1_048_576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // A batch request is small by construction; refusing an oversized body keeps
    // a malformed client from making the dev service hold a route's worth of RAM.
    if (size > limitBytes) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createDevWorldService({ cacheRoot, logger = console } = {}) {
  const root = resolve(cacheRoot ?? join(ROOT, "tmp", "world-runtime-cache"));
  /** revision -> {manifest, ready:Map, objectsDir} */
  const revisions = new Map();
  const metrics = {
    availabilityRequests: 0,
    addressesQueried: 0,
    objectRequests: 0,
    objectBytes: 0,
    notFound: 0
  };

  async function loadRevision(revision) {
    if (revisions.has(revision)) return revisions.get(revision);
    const dir = join(root, revision);
    let runtime;
    try {
      runtime = JSON.parse(await readFile(join(dir, "runtime-manifest.json"), "utf8"));
    } catch {
      revisions.set(revision, null);
      return null;
    }
    const entry = {
      runtime,
      objectsDir: join(dir, "objects"),
      ready: new Map(Object.entries(runtime.ready ?? {}))
    };
    revisions.set(revision, entry);
    logger.info?.(
      `[world] revision ${revision}: ${runtime.objects} objects over ${runtime.addresses} addresses`
    );
    return entry;
  }

  /**
   * The manifest the browser sees.
   *
   * It names a revision, an availability endpoint and supported levels — and
   * deliberately carries no tile index. Under global-addressable coverage an
   * index would be a list of every compiled tile on Earth, which is exactly the
   * artefact this phase exists to avoid.
   */
  function manifestFor(revision, entry, base) {
    return {
      schemaVersion: 1,
      tileFormatVersion: 1,
      overtureRelease: entry.runtime.overtureRelease,
      overtureSchemaVersion: entry.runtime.overtureSchemaVersion ?? "1.11.0",
      generatedAt: entry.runtime.generatedAt,
      tileAddressing: "web-mercator-zxy",
      availableLevels: [entry.runtime.zoom],
      supportedLevels: [entry.runtime.zoom],
      themes: ["transportation", "buildings"],
      coverageMode: "global-addressable",
      worldRevision: revision,
      compilerVersion: entry.runtime.compilerVersion,
      ...(entry.runtime.urbanCompilerVersion
        ? { urbanCompilerVersion: entry.runtime.urbanCompilerVersion }
        : {}),
      roads: { template: `${base}/objects/roads/{z}/{x}/{y}.jlst`, format: "jlst" },
      buildings: { template: `${base}/objects/buildings/{z}/{x}/{y}.jlst`, format: "jlst" },
      availability: { url: `${base}/availability`, maximumBatch: 128 },
      attribution: ["© Overture Maps Foundation", "© OpenStreetMap contributors"]
    };
  }

  return {
    metrics,
    /** Connect-style middleware; `base` is the mount prefix. */
    middleware(base) {
      return async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (!url.pathname.startsWith(`${base}/`)) return next();
        const rest = url.pathname.slice(base.length);
        // <revision>/<operation...>. The revision is matched against loaded
        // directories, never used to build a path before that check.
        const match = /^\/([A-Za-z0-9._-]{1,80})(\/.*)$/.exec(rest);
        if (!match) return json(res, 404, { error: "not found" });
        const [, revision, operation] = match;
        const entry = await loadRevision(revision);
        if (!entry) return json(res, 404, { error: "unknown world revision" });

        if (operation === "/manifest.json" && req.method === "GET") {
          return json(res, 200, manifestFor(revision, entry, `${base}/${revision}`));
        }

        if (operation === "/availability" && req.method === "POST") {
          let body;
          try {
            body = JSON.parse(await readBody(req));
          } catch {
            return json(res, 400, { error: "invalid request body" });
          }
          if (body?.worldRevision && body.worldRevision !== revision) {
            return json(res, 409, { error: "revision mismatch" });
          }
          const tiles = Array.isArray(body?.tiles) ? body.tiles.slice(0, 128) : [];
          metrics.availabilityRequests += 1;
          metrics.addressesQueried += tiles.length;
          const answer = [];
          for (const tile of tiles) {
            const kind = typeof tile?.kind === "string" ? tile.kind : "";
            const z = Number(tile?.z);
            const x = Number(tile?.x);
            const y = Number(tile?.y);
            if (!KINDS.has(kind) || ![z, x, y].every(Number.isInteger)) continue;
            // A level this world was never compiled for is UNSUPPORTED, which is
            // a different answer from "not compiled yet" and must not be retried.
            if (z !== entry.runtime.zoom) {
              answer.push({ kind, z, x, y, state: "UNSUPPORTED" });
              continue;
            }
            const known = entry.ready.get(`${z}/${x}/${y}`);
            answer.push(
              known?.[kind]
                ? { kind, z, x, y, state: "READY" }
                : { kind, z, x, y, state: "MISSING" }
            );
          }
          return json(res, 200, { worldRevision: revision, tiles: answer });
        }

        const object = OBJECT_ROUTE.exec(operation);
        if (object && req.method === "GET") {
          const [, kind, zRaw, xRaw, yRaw] = object;
          const z = Number(zRaw);
          const x = Number(xRaw);
          const y = Number(yRaw);
          if (!KINDS.has(kind)) return json(res, 404, { error: "unknown kind" });
          const scale = 2 ** z;
          if (z !== entry.runtime.zoom || x < 0 || y < 0 || x >= scale || y >= scale) {
            return json(res, 404, { error: "address outside world" });
          }
          // Path built only from a whitelisted kind and three integers.
          const file = join(entry.objectsDir, kind, String(z), String(x), `${y}.jlst`);
          try {
            const info = await stat(file);
            const bytes = await readFile(file);
            metrics.objectRequests += 1;
            metrics.objectBytes += info.size;
            res.statusCode = 200;
            res.setHeader("content-type", "application/octet-stream");
            // Objects are immutable within a revision, so they may be cached hard.
            res.setHeader("cache-control", "public, max-age=31536000, immutable");
            res.setHeader("content-length", String(info.size));
            return res.end(bytes);
          } catch {
            metrics.notFound += 1;
            return json(res, 404, { error: "object not materialized" });
          }
        }

        return json(res, 404, { error: "not found" });
      };
    }
  };
}

/** Vite plugin mounting the service on the dev server. */
export function devWorldServicePlugin({ base = "/world/global", cacheRoot } = {}) {
  const mount = (server) => {
    const service = createDevWorldService({ cacheRoot, logger: server.config.logger });
    server.middlewares.use(service.middleware(base));
    server.config.logger.info?.(`[world] global-addressable dev service mounted at ${base}`);
    if (process.env.JL_WORLD_SERVICE_DEBUG) {
      server.middlewares.use(`${base}/__metrics`, (_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(service.metrics));
      });
    }
  };
  return {
    name: "jet-legends-dev-world-service",
    apply: "serve",
    configureServer(server) {
      mount(server);
    },
    configurePreviewServer(server) {
      mount(server);
    }
  };
}
