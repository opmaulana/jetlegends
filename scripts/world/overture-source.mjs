/**
 * OvertureSourceReader — bounded, streaming reads of official Overture GeoParquet.
 *
 * The memory contract is the important part of this module, and it is deliberately
 * different from the legacy regional extractor. That extractor queries a region and
 * accumulates every feature into grouped JS arrays before partitioning; acceptable
 * for a bounded NYC/Rotterdam pack, but it assumes a dense region fits in RAM. A
 * 12x12-degree cluster is a safety *maximum*, never a promise about memory.
 *
 * So nothing here ever holds a whole result set. DuckDB writes newline-delimited
 * JSON to a scratch file, and Node streams that file one record at a time into a
 * caller-supplied callback. Peak JS heap is therefore one record plus write
 * buffers, whatever the region's density.
 *
 *   S3 GeoParquet -> DuckDB (bbox-pruned, selected columns) -> NDJSON scratch
 *     -> line-by-line stream -> normalize -> caller spools toward target tiles
 *
 * Two source modes exist: `aws` for the real bucket and `fixture` for a local
 * directory of parquet/NDJSON, so tests never touch the network.
 */
import { spawn, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as setNodeTimeout } from "node:timers";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import process from "node:process";
import console from "node:console";

export const OVERTURE_BUCKET = "overturemaps-us-west-2";
export const OVERTURE_REGION = "us-west-2";

/** One extraction is capped at this span, mirroring the legacy CLI's guard. */
export const MAXIMUM_SOURCE_SPAN_DEGREES = 12;

export class OvertureSourceError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "OvertureSourceError";
    this.detail = detail;
  }
}

export class OvertureSchemaError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "OvertureSchemaError";
    this.detail = detail;
  }
}

/**
 * Themes and types this compiler consumes, with the columns it actually needs.
 *
 * Selecting columns explicitly is not a micro-optimisation: Overture rows carry
 * large nested structures, and pulling them all would multiply both scan cost and
 * output size for fields Jet Legends never reads.
 */
export const SOURCE_SELECTIONS = Object.freeze({
  segment: {
    theme: "transportation",
    type: "segment",
    columns: [
      "id",
      "subtype",
      "class",
      "subclass",
      "names",
      "connectors",
      "road_surface",
      "road_flags",
      "speed_limits",
      // Release 2026-07-22.0 carries `level_rules`, not the scalar `level` the
      // buildings themes use. Verified by introspecting the published schema.
      "level_rules",
      "sources",
      "bbox",
      "geometry"
    ]
  },
  connector: {
    theme: "transportation",
    type: "connector",
    columns: ["id", "sources", "bbox", "geometry"]
  },
  building: {
    theme: "buildings",
    type: "building",
    columns: [
      "id",
      "subtype",
      "class",
      "names",
      "height",
      "min_height",
      "num_floors",
      "num_floors_underground",
      "roof_shape",
      "roof_material",
      "roof_color",
      "facade_material",
      "facade_color",
      "level",
      /** Lets the compiler know a footprint has parts without probing for them. */
      "has_parts",
      "sources",
      "bbox",
      "geometry"
    ]
  },
  building_part: {
    theme: "buildings",
    type: "building_part",
    columns: [
      "id",
      "building_id",
      "height",
      "min_height",
      "num_floors",
      "roof_shape",
      "facade_material",
      "sources",
      "bbox",
      "geometry"
    ]
  }
});

function requireDuckDb() {
  const probe = spawnSync("duckdb", ["-c", "SELECT 1;"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    throw new OvertureSourceError(
      "DuckDB CLI is required for Overture source reads. Install it (brew install duckdb).",
      probe.stderr ?? String(probe.error)
    );
  }
}

/**
 * Discover releases actually published upstream.
 *
 * Overture prunes old releases, so a remembered release name is not evidence that
 * it still exists. Discovery lists the bucket and returns concrete names, newest
 * last. `latest` is never a publishable value — it may only be used to *select*
 * a concrete release here.
 */
export async function discoverOvertureReleases({ bucket = OVERTURE_BUCKET, region = OVERTURE_REGION } = {}) {
  const result = spawnSync(
    "aws",
    ["s3", "ls", `s3://${bucket}/release/`, "--no-sign-request", "--region", region],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  if (result.status !== 0) {
    throw new OvertureSourceError("Unable to list Overture releases.", result.stderr);
  }
  const releases = [];
  for (const line of result.stdout.split("\n")) {
    const match = /PRE\s+(\d{4}-\d{2}-\d{2}\.\d+)\//.exec(line.trim());
    if (match) releases.push(match[1]);
  }
  releases.sort();
  return releases;
}

/**
 * Resolve a concrete release, optionally verifying it against upstream.
 *
 * `latest` resolves to the newest discovered release. Anything else must be a
 * concrete name; when `verify` is set it must also still exist upstream, so a
 * build cannot silently pin a release Overture has already deleted.
 */
export async function resolveOvertureRelease({ release, verify = true, bucket, region } = {}) {
  if (!release) throw new OvertureSourceError("A release (or 'latest') is required.");
  const discovered = verify || release === "latest" ? await discoverOvertureReleases({ bucket, region }) : [];
  if (release === "latest") {
    if (discovered.length === 0) {
      throw new OvertureSourceError("No Overture releases were discovered upstream.");
    }
    return { release: discovered[discovered.length - 1], discovered, resolvedFrom: "latest" };
  }
  if (verify && !discovered.includes(release)) {
    throw new OvertureSourceError(
      `Overture release ${release} is not present upstream. Available: ${discovered.join(", ") || "none"}.`,
      { release, discovered }
    );
  }
  return { release, discovered, resolvedFrom: "explicit" };
}

function assertBoundedSpan(bounds) {
  const spanLon = bounds.east - bounds.west;
  const spanLat = bounds.north - bounds.south;
  if (spanLon <= 0 || spanLat <= 0) {
    throw new OvertureSourceError("Source bounds must have positive span.", bounds);
  }
  if (spanLon > MAXIMUM_SOURCE_SPAN_DEGREES || spanLat > MAXIMUM_SOURCE_SPAN_DEGREES) {
    throw new OvertureSourceError(
      `One source read is capped at ${MAXIMUM_SOURCE_SPAN_DEGREES}x${MAXIMUM_SOURCE_SPAN_DEGREES} ` +
        `degrees; got ${spanLon.toFixed(2)}x${spanLat.toFixed(2)}. Use explicit regional batches.`,
      bounds
    );
  }
}

/**
 * Proper bbox intersection.
 *
 * Testing only `xmin`/`ymin` (as a first probe of this dataset did) silently drops
 * every feature that starts outside the window and reaches into it — precisely the
 * boundary-crossing roads this compiler must preserve.
 */
function bboxIntersectionSql(bounds) {
  return (
    `bbox.xmin <= ${bounds.east} AND bbox.xmax >= ${bounds.west} AND ` +
    `bbox.ymin <= ${bounds.north} AND bbox.ymax >= ${bounds.south}`
  );
}

export class OvertureSourceReader {
  /**
   * @param {{
   *   release: string,
   *   mode?: "aws" | "fixture",
   *   fixtureRoot?: string,
   *   bucket?: string,
   *   region?: string,
   *   scratchDir?: string,
   *   logger?: object
   * }} options
   */
  constructor({
    release,
    mode = "aws",
    fixtureRoot,
    localCacheDir,
    localCacheManifest,
    bucket = OVERTURE_BUCKET,
    region = OVERTURE_REGION,
    scratchDir,
    logger = console
  }) {
    if (!release || release === "latest") {
      throw new OvertureSourceError("OvertureSourceReader requires a concrete release.");
    }
    if (mode === "fixture" && !fixtureRoot) {
      throw new OvertureSourceError("Fixture mode requires fixtureRoot.");
    }
    // `local-cache` is an explicit BENCHMARK transport, never an implicit
    // production source. It must be asked for by name and given a path; the
    // public S3 path stays the default so no deployment can drift onto a local
    // copy by accident.
    if (mode === "local-cache" && !localCacheDir) {
      throw new OvertureSourceError("local-cache mode requires an explicit localCacheDir.");
    }
    this.release = release;
    this.mode = mode;
    this.fixtureRoot = fixtureRoot ? resolve(fixtureRoot) : undefined;
    this.localCacheDir = localCacheDir ? resolve(localCacheDir) : undefined;
    /** sourceUri -> localPath, built from the cache manifest. */
    this.localCacheMap = new Map(
      (localCacheManifest?.parts ?? []).map((part) => [part.sourceUri, part.localPath])
    );
    this.bucket = bucket;
    this.region = region;
    this.scratchDir = resolve(scratchDir ?? join(process.cwd(), "tmp", "world-scratch"));
    this.logger = logger;
    this.metrics = {
      queries: 0,
      recordsStreamed: 0,
      scratchBytesWritten: 0,
      scratchBytesPeak: 0,
      queryMsTotal: 0,
      /**
       * Source reads that will leave this host. Under `local-cache` httpfs is
       * never even loaded, so this staying at 0 is a structural property rather
       * than an optimistic one — but it is counted explicitly so a caller can
       * assert it instead of inferring it from the mode.
       */
      networkAttempts: 0
    };
  }

  /** Where a theme/type lives, in either mode. */
  #sourceGlob(theme, type) {
    if (this.mode === "fixture") {
      return join(this.fixtureRoot, `theme=${theme}`, `type=${type}`, "*");
    }
    return `s3://${this.bucket}/release/${this.release}/theme=${theme}/type=${type}/*`;
  }

  /**
   * The read target for a query: either the whole-type wildcard, or the explicit
   * list of STAC-selected part files whose bbox intersects the query.
   *
   * DuckDB accepts a list literal of paths, so targeting is a change of argument
   * rather than a change of engine.
   */
  #readTarget(theme, type, assetUris) {
    if (assetUris && assetUris.length > 0) {
      const mapped = assetUris.map((uri) => this.#transportFor(uri));
      return `[${mapped.map((uri) => `'${uri}'`).join(", ")}]`;
    }
    if (this.mode === "local-cache") {
      throw new OvertureSourceError(
        "local-cache mode requires explicit assetUris; there is no local glob."
      );
    }
    return `'${this.#sourceGlob(theme, type)}'`;
  }

  /**
   * Map a selected source key to the bytes that will actually be read.
   *
   * Only transport changes. A part that is not cached is a hard error rather
   * than a silent fall back to S3, because a benchmark that quietly mixed local
   * and remote reads would measure neither.
   */
  #transportFor(uri) {
    if (this.mode !== "local-cache") {
      if (typeof uri === "string" && uri.startsWith("s3://")) this.metrics.networkAttempts += 1;
      return uri;
    }
    const local = this.localCacheMap.get(uri);
    if (!local) {
      throw new OvertureSourceError(
        `local-cache mode is missing a required source object: ${uri}`,
        { cached: this.localCacheMap.size }
      );
    }
    return local;
  }

  #preamble() {
    if (this.mode === "local-cache") {
      return ["INSTALL spatial;", "LOAD spatial;"].join("\n");
    }
    if (this.mode === "fixture") {
      return ["INSTALL spatial;", "LOAD spatial;"].join("\n");
    }
    return [
      "INSTALL spatial;",
      "LOAD spatial;",
      "INSTALL httpfs;",
      "LOAD httpfs;",
      `SET s3_region='${this.region}';`,
      // Anonymous access to a public bucket. No credentials are read or written.
      "SET s3_access_key_id='';",
      "SET s3_secret_access_key='';",
      "SET enable_http_metadata_cache=true;",
      // Remote parquet parts are large and S3 occasionally stalls a range read.
      // Without these, one slow GET aborts an entire compilation.
      "SET http_timeout=120000;",
      "SET http_retries=5;",
      "SET http_retry_backoff=2;"
    ].join("\n");
  }

  /**
   * Stream records for one selection within `bounds`, invoking `onRecord` per row.
   *
   * The result set is never materialised in JS. DuckDB COPYs it to an NDJSON
   * scratch file and Node reads that file line by line, so peak heap is one record
   * regardless of how dense the region is. The scratch file is always removed,
   * including on failure.
   *
   * @returns {Promise<{ records: number, scratchBytes: number, durationMs: number }>}
   */
  async streamSelection({ selection, bounds, onRecord, extraWhere, assetUris }) {
    const spec = SOURCE_SELECTIONS[selection];
    if (!spec) throw new OvertureSourceError(`Unknown source selection ${selection}.`);
    if (typeof onRecord !== "function") {
      throw new OvertureSourceError("streamSelection requires an onRecord callback.");
    }
    assertBoundedSpan(bounds);
    requireDuckDb();

    await mkdir(this.scratchDir, { recursive: true });
    const scratchPath = join(this.scratchDir, `${selection}-${randomUUID()}.ndjson`);
    const columns = spec.columns
      .map((column) =>
        column === "geometry" ? "ST_AsGeoJSON(geometry) AS geometry_json" : `"${column}"`
      )
      .join(", ");

    const where = [bboxIntersectionSql(bounds), extraWhere].filter(Boolean).join(" AND ");
    const target = this.#readTarget(spec.theme, spec.type, assetUris);
    // hive_partitioning only applies to the directory-glob form; an explicit file
    // list carries no hive keys to parse.
    const readArgs = assetUris && assetUris.length > 0 ? "" : ", hive_partitioning=1";
    const sql = [
      this.#preamble(),
      `COPY (SELECT ${columns} FROM read_parquet(${target}${readArgs}) ` +
        `WHERE ${where}) TO '${scratchPath}' (FORMAT JSON);`
    ].join("\n");

    const started = Date.now();
    this.metrics.queries += 1;
    try {
      await this.#runWithRetry(sql);
      const info = await stat(scratchPath).catch(() => null);
      const scratchBytes = info?.size ?? 0;
      this.metrics.scratchBytesWritten += scratchBytes;
      this.metrics.scratchBytesPeak = Math.max(this.metrics.scratchBytesPeak, scratchBytes);

      let records = 0;
      const stream = createReadStream(scratchPath, { encoding: "utf8" });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch (error) {
            throw new OvertureSchemaError(
              `Unparseable source record in ${selection}: ${error.message}`,
              trimmed.slice(0, 200)
            );
          }
          records += 1;
          this.metrics.recordsStreamed += 1;
          // Await per record so a slow consumer applies backpressure rather than
          // letting the caller queue the whole region.
          await onRecord(parsed, records);
        }
      } finally {
        lines.close();
        stream.close();
      }

      const durationMs = Date.now() - started;
      this.metrics.queryMsTotal += durationMs;
      // Per-selection breakdown, so cost can be attributed to a specific theme
      // rather than to "the compile" as a whole.
      this.metrics.bySelection ??= {};
      const bucket = (this.metrics.bySelection[selection] ??= {
        calls: 0,
        ms: 0,
        records: 0,
        scratchBytes: 0
      });
      bucket.calls += 1;
      bucket.ms += durationMs;
      bucket.records += records;
      bucket.scratchBytes += scratchBytes;
      return { records, scratchBytes, durationMs };
    } finally {
      // Temporary source data never persists; only compiled tiles do.
      await rm(scratchPath, { force: true });
    }
  }

  /**
   * Retry only transient failures, with backoff. A schema error is rethrown
   * immediately so an incompatible release still fails closed rather than being
   * retried into the same wall.
   */
  async #runWithRetry(sql, attempts = 5) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.#runDuckDb(sql);
        return;
      } catch (error) {
        if (!error?.transient || attempt >= attempts) throw error;
        this.metrics.transientRetries = (this.metrics.transientRetries ?? 0) + 1;
        this.logger.warn?.(
          `Transient source read failure (attempt ${attempt}/${attempts}); retrying.`
        );
        // Each attempt re-runs a query that can take minutes, so back off far
        // enough for a DNS/network blip to clear rather than burning retries.
        const delayMs = Math.min(30_000, 3000 * 2 ** (attempt - 1));
        await new Promise((resolveDelay) => setNodeTimeout(resolveDelay, delayMs));
      }
    }
  }

  #runDuckDb(sql) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("duckdb", ["-c", sql], { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
      });
      child.stdout.resume();
      child.on("error", (error) =>
        rejectPromise(new OvertureSourceError("Unable to run DuckDB.", String(error)))
      );
      child.on("close", (code) => {
        if (code === 0) {
          resolvePromise();
          return;
        }
        // Network/IO stalls are transient and worth retrying; a schema mismatch
        // never is. Distinguishing them keeps fail-closed behaviour intact while
        // stopping one slow S3 range read from failing a whole compilation.
        if (/IO Error|Timeout was reached|Connection|HTTP (GET|HEAD)|curl|resolve hostname/i.test(stderr)) {
          const error = new OvertureSourceError(
            `Transient source read failure: ${stderr.trim().slice(0, 300)}`,
            stderr.trim().slice(0, 2000)
          );
          error.transient = true;
          rejectPromise(error);
          return;
        }
        // A missing column is a schema incompatibility, not a transient failure:
        // fail closed so a new release cannot silently produce malformed tiles.
        if (/Binder Error|column .* not found|Referenced column/i.test(stderr)) {
          rejectPromise(
            new OvertureSchemaError(
              `Overture release ${this.release} is schema-incompatible with this compiler.`,
              stderr.trim().slice(0, 2000)
            )
          );
          return;
        }
        rejectPromise(
          new OvertureSourceError(`DuckDB exited ${code}.`, stderr.trim().slice(0, 2000))
        );
      });
    });
  }

  /**
   * Actual column names published for a theme/type.
   *
   * Reads only the schema (LIMIT 0), so this costs a metadata read rather than a
   * scan.
   */
  async describeSelection(selection) {
    const spec = SOURCE_SELECTIONS[selection];
    if (!spec) throw new OvertureSourceError(`Unknown source selection ${selection}.`);
    requireDuckDb();
    await mkdir(this.scratchDir, { recursive: true });
    const scratchPath = join(this.scratchDir, `schema-${selection}-${randomUUID()}.ndjson`);
    const sql = [
      this.#preamble(),
      `COPY (SELECT column_name FROM (DESCRIBE SELECT * FROM ` +
        `read_parquet('${this.#sourceGlob(spec.theme, spec.type)}', hive_partitioning=1) LIMIT 0)) ` +
        `TO '${scratchPath}' (FORMAT JSON);`
    ].join("\n");
    try {
      await this.#runDuckDb(sql);
      const columns = [];
      const stream = createReadStream(scratchPath, { encoding: "utf8" });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) columns.push(JSON.parse(trimmed).column_name);
        }
      } finally {
        lines.close();
        stream.close();
      }
      return columns.sort();
    } finally {
      await rm(scratchPath, { force: true });
    }
  }

  /**
   * Fail closed on schema drift.
   *
   * Overture releases are temporary upstream artifacts and their schemas move
   * between them — release 2026-07-22.0 replaced transportation's scalar `level`
   * with `level_rules`, for instance. Comparing required against published columns
   * names the exact incompatible field, which is far more useful than a DuckDB
   * binder error, and guarantees an incompatible release cannot silently produce
   * malformed JLST: the existing compiled revision simply stays operational.
   */
  async validateSchema({ selections = Object.keys(SOURCE_SELECTIONS) } = {}) {
    const report = { release: this.release, selections: {}, compatible: true };
    for (const selection of selections) {
      const spec = SOURCE_SELECTIONS[selection];
      const published = await this.describeSelection(selection);
      const required = spec.columns.filter((column) => column !== "geometry");
      const missing = required.filter((column) => !published.includes(column));
      // `geometry` is read through ST_AsGeoJSON, so check it separately.
      if (!published.includes("geometry")) missing.push("geometry");
      report.selections[selection] = { published: published.length, missing };
      if (missing.length > 0) report.compatible = false;
    }
    if (!report.compatible) {
      const detail = Object.entries(report.selections)
        .filter(([, value]) => value.missing.length > 0)
        .map(([selection, value]) => `${selection}: missing ${value.missing.join(", ")}`)
        .join("; ");
      throw new OvertureSchemaError(
        `Overture release ${this.release} is schema-incompatible with this compiler (${detail}).`,
        report
      );
    }
    return report;
  }

  /** Cheap reachability/schema probe: selects the real columns, returns a count. */
  async probeSelection({ selection, bounds }) {
    const spec = SOURCE_SELECTIONS[selection];
    if (!spec) throw new OvertureSourceError(`Unknown source selection ${selection}.`);
    assertBoundedSpan(bounds);
    requireDuckDb();
    let count = 0;
    await this.streamSelection({
      selection,
      bounds,
      onRecord: () => {
        count += 1;
      }
    });
    return { selection, count };
  }

  get stats() {
    return { ...this.metrics, release: this.release, mode: this.mode };
  }
}

export { bboxIntersectionSql, assertBoundedSpan };
