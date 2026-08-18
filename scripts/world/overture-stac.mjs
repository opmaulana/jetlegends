/**
 * Overture STAC catalog client.
 *
 * STAC is Overture's machine-readable source of truth: it names the current
 * release, the schema version, the published columns, and — critically — the
 * individual GeoParquet part files with their bounding boxes.
 *
 * That last point is what makes lazy compilation affordable. The wildcard glob
 * `theme=transportation/type=segment/*` forces DuckDB to open row-group metadata
 * across all 128 parts (348.7M segment rows globally) even for a 0.04-degree
 * window. Selecting only the parts whose bbox intersects the query turns that
 * into a handful of files.
 *
 * The human-readable release calendar is deliberately NOT consulted: it lags the
 * live state (it still labelled 2026-06-17.0 current while STAC and the bucket
 * had moved to 2026-07-22.0).
 */
/* global AbortController, fetch */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as setNodeTimeout, clearTimeout as clearNodeTimeout } from "node:timers";
import { join, resolve } from "node:path";
import process from "node:process";
import console from "node:console";

export const STAC_ROOT = "https://stac.overturemaps.org/catalog.json";

export class OvertureStacError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "OvertureStacError";
    this.detail = detail;
  }
}

async function fetchJson(url, { timeoutMs = 60_000 } = {}) {
  const controller = new AbortController();
  const timer = setNodeTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new OvertureStacError(`STAC request failed: ${url}`, response.status);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof OvertureStacError) throw error;
    throw new OvertureStacError(`Unable to fetch STAC document ${url}.`, String(error));
  } finally {
    clearNodeTimeout(timer);
  }
}

/** `https://bucket.s3.region.amazonaws.com/key` -> `s3://bucket/key`. */
export function s3UriFromHref(href) {
  const match = /^https:\/\/([^.]+)\.s3\.[^/]+\.amazonaws\.com\/(.+)$/.exec(href);
  return match ? `s3://${match[1]}/${match[2]}` : href;
}

function bboxIntersects(bbox, bounds) {
  const [west, south, east, north] = bbox;
  return west <= bounds.east && east >= bounds.west && south <= bounds.north && north >= bounds.south;
}

export class OvertureStacCatalog {
  constructor({ root = STAC_ROOT, cacheDir, logger = console } = {}) {
    this.root = root;
    this.cacheDir = resolve(cacheDir ?? join(process.cwd(), "tmp", "world-scratch", "stac-cache"));
    this.logger = logger;
    this.discoveredAt = null;
    this.metrics = { documentsFetched: 0, cacheHits: 0 };
  }

  #cachePath(name) {
    return join(this.cacheDir, `${name.replace(/[^\w.-]/g, "_")}.json`);
  }

  async #readCache(name) {
    try {
      return JSON.parse(await readFile(this.#cachePath(name), "utf8"));
    } catch {
      return null;
    }
  }

  async #writeCache(name, value) {
    await mkdir(this.cacheDir, { recursive: true });
    await writeFile(this.#cachePath(name), JSON.stringify(value), "utf8");
  }

  async #cached(name, loader) {
    await mkdir(this.cacheDir, { recursive: true });
    const cached = await this.#readCache(name);
    if (cached) {
      this.metrics.cacheHits += 1;
      return cached;
    }
    const value = await loader();
    this.metrics.documentsFetched += 1;
    await this.#writeCache(name, value);
    return value;
  }

  /**
   * The authoritative current release.
   *
   * The root catalog carries an explicit `latest` field and a child link marked
   * `latest: true`; both are checked so a change to either representation is
   * noticed rather than silently mis-resolved.
   */
  async discoverReleases({ allowCache = true } = {}) {
    // The catalog is the authority, but it is not always reachable: it returned
    // S3 NoSuchKey mid-session once while every parquet asset stayed served.
    // A discovery outage must not make a pinned revision unbuildable, because a
    // published release's STAC metadata is immutable — so a cached copy is still
    // a correct answer for that release. Only genuine absence of the release
    // data itself should move a revision to CACHE_ONLY.
    let catalog;
    let fromCache = false;
    try {
      catalog = await fetchJson(this.root);
      this.metrics.documentsFetched += 1;
      await this.#writeCache("root-catalog", catalog);
    } catch (error) {
      if (!allowCache) throw error;
      catalog = await this.#readCache("root-catalog");
      if (!catalog) throw error;
      fromCache = true;
      this.metrics.cacheHits += 1;
      this.logger.warn?.(
        `STAC catalog unreachable (${error.detail ?? error.message}); using cached discovery.`
      );
    }
    this.discoveredAt = new Date().toISOString();
    this.fromCache = fromCache;
    const children = (catalog.links ?? []).filter((link) => link.rel === "child");
    const releases = children
      .map((link) => {
        const match = /\/(\d{4}-\d{2}-\d{2}\.\d+)\/catalog\.json$/.exec(link.href ?? "");
        return match ? { release: match[1], href: link.href, latest: link.latest === true } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.release.localeCompare(b.release));

    const flagged = releases.find((entry) => entry.latest)?.release ?? null;
    const declared = typeof catalog.latest === "string" ? catalog.latest : null;
    if (declared && flagged && declared !== flagged) {
      throw new OvertureStacError(
        `STAC disagrees with itself about the latest release (${declared} vs ${flagged}).`,
        { declared, flagged }
      );
    }
    return {
      catalogUrl: this.root,
      discoveredAt: this.discoveredAt,
      /** True when the catalog was unreachable and cached metadata was used. */
      fromCache,
      latest: declared ?? flagged,
      releases: releases.map((entry) => entry.release),
      entries: releases
    };
  }

  /** Release-level metadata, including the schema version this release ships. */
  async describeRelease(release) {
    const catalog = await this.#cached(`release-${release}`, () =>
      fetchJson(`https://stac.overturemaps.org/${release}/catalog.json`)
    );
    return {
      release,
      schemaVersion: catalog["schema:version"] ?? null,
      schemaTag: catalog["schema:tag"] ?? null,
      releaseVersion: catalog["release:version"] ?? null,
      themes: (catalog.links ?? [])
        .filter((link) => link.rel === "child")
        .map((link) => link.title)
        .filter(Boolean)
        .sort()
    };
  }

  /**
   * Collection metadata plus every part file with its bbox.
   *
   * Item documents are fetched once per release/theme/type and cached, because
   * the asset filenames carry generated UUIDs and cannot be derived from the item
   * id. The bbox in `extent.spatial.bbox` appears to parallel the item order, but
   * that correspondence is an assumption, so the authoritative per-item bbox is
   * read from the item document itself.
   */
  async describeCollection({ release, theme, type }) {
    return this.#cached(`collection-${release}-${theme}-${type}`, async () => {
      const collection = await fetchJson(
        `https://stac.overturemaps.org/${release}/${theme}/${type}/collection.json`
      );
      const itemLinks = (collection.links ?? []).filter((link) => link.rel === "item");
      const items = [];
      const concurrency = 16;
      for (let index = 0; index < itemLinks.length; index += concurrency) {
        const batch = itemLinks.slice(index, index + concurrency);
        const fetched = await Promise.all(batch.map((link) => fetchJson(link.href)));
        for (const item of fetched) {
          const assets = item.assets ?? {};
          const href = assets.aws?.href ?? assets.azure?.href ?? null;
          if (!href || !Array.isArray(item.bbox)) continue;
          items.push({
            id: item.id,
            bbox: item.bbox,
            href,
            s3Uri: s3UriFromHref(href),
            numRows: item.properties?.num_rows ?? null,
            numRowGroups: item.properties?.num_row_groups ?? null
          });
        }
      }
      return {
        release,
        theme,
        type,
        columns: (collection["table:columns"] ?? []).map((column) => column.name),
        rowCount: collection["table:row_count"] ?? null,
        geoparquetVersion: collection["geoparquet:version"] ?? null,
        items
      };
    });
  }

  /**
   * Part files whose bbox intersects `bounds`.
   *
   * This is candidate selection only — an intersecting part merely *may* contain
   * relevant rows. Row-level filtering and exact geometry membership happen
   * downstream.
   */
  async selectAssets({ release, theme, type, bounds }) {
    const collection = await this.describeCollection({ release, theme, type });
    const matching = collection.items.filter((item) => bboxIntersects(item.bbox, bounds));
    return {
      release,
      theme,
      type,
      totalParts: collection.items.length,
      selectedParts: matching.length,
      totalRows: collection.rowCount,
      candidateRows: matching.reduce((sum, item) => sum + (item.numRows ?? 0), 0),
      columns: collection.columns,
      uris: matching.map((item) => item.s3Uri),
      hrefs: matching.map((item) => item.href)
    };
  }

  get stats() {
    return { ...this.metrics, catalogUrl: this.root, discoveredAt: this.discoveredAt };
  }
}
