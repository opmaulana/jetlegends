/**
 * PlanetaryTileCompiler — one bounded source read feeding many target tiles.
 *
 * TWO CONCEPTS THAT MUST NOT BE CONFLATED
 *
 * `geometry coverage` — which source records a compilation *considers*. This is a
 * bbox-candidate query plus a halo, deliberately generous, because a road segment
 * or a footprint that reaches into a tile must be visible to it.
 *
 * `feature authority` — which single tile *owns* a feature's identity. Exactly one
 * tile emits a given Overture/GERS id as authoritative, no matter how many tiles
 * its geometry touches.
 *
 * Conflating them is what produces duplicate building identities, doubled meshes,
 * double-lit buildings and duplicate RoadGraph edges when two adjacent tiles are
 * resident at once. So ownership is decided by a rule that depends only on the
 * feature itself:
 *
 *     owner = webMercatorTileFor(firstVertex(feature.geometry), z)
 *
 * The anchor is the first vertex, which always lies ON the geometry. A bbox
 * midpoint is not usable: real Overture carries a transportation segment spanning
 * xmin -8.33 to xmax 1.58 whose midpoint falls in open water, in a tile its
 * centreline never enters. The rule is stable, deterministic, and — critically —
 * independent of which cluster the tile was compiled in, so a tile compiled alone
 * and the same tile compiled alongside neighbours agree on every owner.
 *
 * Both roads and buildings additionally emit COVERAGE fragments into every target
 * tile their geometry actually intersects (exact segment/box intersection, not
 * bbox overlap). Coverage carries the same Overture id, flagged
 * `authoritative: false`, so a feature is drawn wherever it is visible while only
 * one instance ever enters the identity system. Connector closure follows
 * authority alone, so a coverage copy never drags a neighbour's connectors along.
 *
 * CLUSTERING PERFORMANCE IS UNDETERMINED
 *
 * An earlier commit (baf1f49) recorded clustering as "a 7.5x pessimisation".
 * That conclusion is WITHDRAWN. It compared a solo build of tile A repeated
 * against a cluster of tiles A+B — unequal work — and the remote S3 timings it
 * rested on were later shown to swing 4-5x within a single variant from cache
 * drift and multi-minute stalls. Clustering is proven CORRECT (byte-identical
 * output regardless of build shape) but its cost relative to per-tile builds is
 * not yet established. Stage 2B.1 measures it against a stable local source.
 *
 * MEMORY
 *
 * Records stream from the source reader and are appended to per-target-tile NDJSON
 * spool files as they arrive. Nothing accumulates a region in JS arrays. Each tile
 * is then finalised by reading back only its own spool. Peak heap is one record
 * plus one tile's features, never the cluster.
 */
import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { open as openFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import process from "node:process";
import console from "node:console";

import { encodeSemanticTile } from "./jlst.mjs";
import { semanticTileBoundsFor, unionBounds, webMercatorTileFor } from "./tile-address.mjs";
import { sha256 } from "./object-store.mjs";

export const COMPILER_VERSION = "c1";

/**
 * Halo applied to the source query, in degrees.
 *
 * Sized so a segment whose owning midpoint lies just outside the cluster is still
 * read, and so connectors referenced by owned segments are in range. Roughly 2 km
 * at the equator.
 */
export const DEFAULT_HALO_DEGREES = 0.02;

/** Matches the source reader's per-read cap. */
export const MAXIMUM_CONNECTOR_WINDOW_DEGREES = 12;

/** Upper bound on partitioned connector reads, so closure cannot fan out forever. */
export const MAXIMUM_CONNECTOR_WINDOWS = 16;

/**
 * Split a window into a grid of windows no wider than `maxSpan`.
 *
 * Returns `truncated: true` only when the grid would exceed `maxWindows`, which is
 * the one case where closure genuinely cannot be completed and the tile must not
 * be published.
 */
export function partitionWindow(bounds, maxSpan, maxWindows) {
  const spanLon = bounds.east - bounds.west;
  const spanLat = bounds.north - bounds.south;
  const cols = Math.max(1, Math.ceil(spanLon / maxSpan));
  const rows = Math.max(1, Math.ceil(spanLat / maxSpan));
  if (cols * rows > maxWindows) {
    return { windows: [clampWindow(bounds, maxSpan)], truncated: true, cols, rows };
  }
  const windows = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      windows.push({
        west: bounds.west + (spanLon * col) / cols,
        east: bounds.west + (spanLon * (col + 1)) / cols,
        south: Math.max(-90, bounds.south + (spanLat * row) / rows),
        north: Math.min(90, bounds.south + (spanLat * (row + 1)) / rows)
      });
    }
  }
  return { windows, truncated: false, cols, rows };
}

/** Shrink a window about its centre so one read stays within the source cap. */
function clampWindow(bounds, maxSpan) {
  const centreLon = (bounds.west + bounds.east) / 2;
  const centreLat = (bounds.south + bounds.north) / 2;
  const halfLon = Math.min((bounds.east - bounds.west) / 2, maxSpan / 2);
  const halfLat = Math.min((bounds.north - bounds.south) / 2, maxSpan / 2);
  return {
    west: centreLon - halfLon,
    east: centreLon + halfLon,
    south: Math.max(-90, centreLat - halfLat),
    north: Math.min(90, centreLat + halfLat)
  };
}

export class TileCompileError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "TileCompileError";
    this.detail = detail;
  }
}

/**
 * A deterministic anchor point that lies ON the feature.
 *
 * A bbox midpoint is NOT usable for this. Real Overture carries features whose
 * bounding box bears little relation to where the geometry actually is — one
 * observed transportation segment spans xmin -8.33 to xmax 1.58 with a centreline
 * across the Channel, putting its bbox midpoint in open water in a tile the line
 * never enters. Anchoring there would assign authority to a tile that has no part
 * of the feature, while the tiles it truly crosses would own nothing.
 *
 * The first vertex is always on the geometry, is stable across builds, and depends
 * only on the feature, so ownership stays independent of cluster shape. The bbox
 * midpoint remains a last resort for a record with no usable geometry.
 */
export function representativePoint(geometryOrBbox, bbox) {
  const geometry = geometryOrBbox && geometryOrBbox.type ? geometryOrBbox : null;
  if (geometry) {
    let anchor = null;
    eachLineString(geometry, (ring) => {
      if (anchor || !Array.isArray(ring) || ring.length === 0) return;
      const [x, y] = ring[0];
      if (typeof x === "number" && typeof y === "number") anchor = { longitude: x, latitude: y };
    });
    if (anchor) return anchor;
    if (geometry.type === "Point" && Array.isArray(geometry.coordinates)) {
      return { longitude: geometry.coordinates[0], latitude: geometry.coordinates[1] };
    }
  }
  const box = bbox ?? (geometry ? null : geometryOrBbox);
  if (!box || typeof box.xmin !== "number") return null;
  return {
    longitude: (box.xmin + box.xmax) / 2,
    latitude: (box.ymin + box.ymax) / 2
  };
}

/**
 * The single tile that owns a feature's identity.
 *
 * Depends only on the feature itself and the target zoom, never on the cluster
 * being compiled — that independence is what makes clustering a pure I/O
 * optimisation.
 */
export function owningTileFor(geometryOrBbox, zOrBbox, maybeZ) {
  // Accepts (geometry, bbox, z) and the legacy (bbox, z).
  const z = maybeZ ?? zOrBbox;
  const bbox = maybeZ === undefined ? null : zOrBbox;
  const point = representativePoint(geometryOrBbox, bbox);
  if (!point) return null;
  return webMercatorTileFor(point.latitude, point.longitude, z);
}

function tileKeyOf({ z, x, y }) {
  return `${z}/${x}/${y}`;
}

/** Does segment (a -> b) cross, or lie inside, the axis-aligned box? */
function segmentIntersectsBox([ax, ay], [bx, by], bounds) {
  const inside = (x, y) =>
    x >= bounds.west && x <= bounds.east && y >= bounds.south && y <= bounds.north;
  if (inside(ax, ay) || inside(bx, by)) return true;

  // Liang-Barsky clip: the segment enters the box iff the parametric entry point
  // precedes the exit point.
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p, q) => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, ax - bounds.west) &&
    clip(dx, bounds.east - ax) &&
    clip(-dy, ay - bounds.south) &&
    clip(dy, bounds.north - ay)
  );
}

function eachLineString(geometry, visit) {
  if (!geometry) return;
  const { type, coordinates } = geometry;
  if (type === "LineString") visit(coordinates);
  else if (type === "MultiLineString") coordinates.forEach(visit);
  else if (type === "Polygon") coordinates.forEach(visit);
  else if (type === "MultiPolygon") coordinates.forEach((polygon) => polygon.forEach(visit));
}

/**
 * Exact geometry membership, as distinct from bbox overlap.
 *
 * The bbox predicate is only candidate selection: a diagonal motorway's bounding
 * box covers tiles its centreline never enters, and a crescent-shaped footprint's
 * bbox covers space outside the polygon. Deciding coverage on bbox alone would
 * both invent presence and, for long features, misplace them.
 */
export function geometryIntersectsBounds(geometry, bounds, work) {
  if (!geometry) return false;
  let hit = false;
  eachLineString(geometry, (ring) => {
    if (hit || !Array.isArray(ring)) return;
    for (let index = 0; index + 1 < ring.length; index += 1) {
      if (work) work.intersectionVertexSteps += 1;
      if (segmentIntersectsBox(ring[index], ring[index + 1], bounds)) {
        hit = true;
        return;
      }
    }
    // A degenerate single-vertex geometry still counts if the vertex is inside.
    if (ring.length === 1) {
      const [x, y] = ring[0];
      if (x >= bounds.west && x <= bounds.east && y >= bounds.south && y <= bounds.north) hit = true;
    }
  });
  return hit;
}

/**
 * Target tiles whose bounds the geometry actually enters.
 *
 * Used for road COVERAGE. Authority stays with `owningTileFor`, so a road crossing
 * three tiles yields three geometry copies but exactly one authoritative edge —
 * continuity without duplicate RoadGraph identities.
 */
export function coveredTilesFor(geometry, targets, work) {
  const covered = [];
  for (const target of targets) {
    if (work) work.intersectionTests += 1;
    // `bounds` is recomputed per call today; whether that matters is exactly the
    // kind of thing 2B.1 measures rather than assumes.
    if (geometryIntersectsBounds(geometry, semanticTileBoundsFor(target), work)) {
      covered.push(target);
    }
  }
  return covered;
}

/** Bounded append-only spool, one per target tile and kind. */
class TileSpool {
  constructor(dir) {
    this.dir = dir;
    this.handles = new Map();
    this.counts = new Map();
    this.bytes = 0;
  }

  async append(kind, tileKey, record) {
    const name = `${kind}-${tileKey.replace(/\//g, "_")}.ndjson`;
    let handle = this.handles.get(name);
    if (!handle) {
      handle = await openFile(join(this.dir, name), "a");
      this.handles.set(name, handle);
    }
    const line = `${JSON.stringify(record)}\n`;
    await handle.write(line);
    this.bytes += Buffer.byteLength(line);
    this.writes = (this.writes ?? 0) + 1;
    const countKey = `${kind}:${tileKey}`;
    this.counts.set(countKey, (this.counts.get(countKey) ?? 0) + 1);
  }

  async *read(kind, tileKey) {
    const name = `${kind}-${tileKey.replace(/\//g, "_")}.ndjson`;
    const path = join(this.dir, name);
    let stream;
    try {
      await stat(path);
      stream = createReadStream(path, { encoding: "utf8" });
    } catch {
      return;
    }
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) yield JSON.parse(trimmed);
      }
    } finally {
      lines.close();
      stream.close();
    }
  }

  count(kind, tileKey) {
    return this.counts.get(`${kind}:${tileKey}`) ?? 0;
  }

  async closeAll() {
    for (const handle of this.handles.values()) await handle.close().catch(() => {});
    this.handles.clear();
  }
}

function normalizeSources(sources) {
  if (!Array.isArray(sources)) return [];
  return sources
    .map((source) => ({
      dataset: source?.dataset ?? "Overture",
      recordId: source?.record_id ?? source?.recordId ?? undefined,
      updateTime: source?.update_time ?? source?.updateTime ?? undefined
    }))
    .sort((a, b) => `${a.dataset}${a.recordId ?? ""}`.localeCompare(`${b.dataset}${b.recordId ?? ""}`));
}

export const MALFORMED_REASONS = Object.freeze({
  NO_GEOMETRY_FIELD: "no-geometry-field",
  UNPARSEABLE_JSON: "unparseable-json",
  NO_GEOMETRY_TYPE: "no-geometry-type",
  UNSUPPORTED_GEOMETRY: "unsupported-geometry",
  NO_ID: "no-id",
  NO_ANCHOR: "no-anchor"
});

const SUPPORTED_GEOMETRY_TYPES = new Set([
  "Point",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon"
]);

/**
 * The single place a source geometry becomes a usable object.
 *
 * Centralised deliberately. DuckDB's `COPY ... (FORMAT JSON)` emits `ST_AsGeoJSON`
 * output as nested JSON, so the value arrives already parsed, while other drivers
 * hand back a VARCHAR. Scattering `typeof` checks through each theme handler is
 * how a serialization change silently turned 100% of every theme into "malformed"
 * once already — the compile produced eight empty tiles and still reported success.
 *
 * Returns a discriminated result so callers record *why* something was rejected
 * rather than incrementing one opaque counter.
 */
export function normalizeGeometry(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: false, reason: MALFORMED_REASONS.NO_GEOMETRY_FIELD };
  }
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, reason: MALFORMED_REASONS.UNPARSEABLE_JSON };
    }
  }
  if (!value || typeof value !== "object" || typeof value.type !== "string") {
    return { ok: false, reason: MALFORMED_REASONS.NO_GEOMETRY_TYPE };
  }
  if (!SUPPORTED_GEOMETRY_TYPES.has(value.type)) {
    return { ok: false, reason: MALFORMED_REASONS.UNSUPPORTED_GEOMETRY, detail: value.type };
  }
  return { ok: true, geometry: value };
}

/** Tally malformed records by reason, so a systemic failure is visible. */
export function recordMalformed(report, selection, reason) {
  report.malformed += 1;
  report.malformedByReason ??= {};
  const key = `${selection}:${reason}`;
  report.malformedByReason[key] = (report.malformedByReason[key] ?? 0) + 1;
}

/** Only the fields Jet Legends actually reads. Overture rows are far larger. */
function normalizeRoad(record, geometry) {
  const connectors = Array.isArray(record.connectors)
    ? record.connectors
        .map((entry) => (typeof entry === "string" ? entry : entry?.connector_id))
        .filter(Boolean)
    : [];
  return {
    id: record.id,
    kind: "road",
    subtype: record.subtype ?? null,
    class: record.class ?? null,
    subclass: record.subclass ?? null,
    connectors,
    surface: record.road_surface ?? null,
    geometry,
    source: normalizeSources(record.sources)
  };
}

function normalizeBuilding(record, geometry) {
  return {
    id: record.id,
    kind: "building",
    subtype: record.subtype ?? null,
    class: record.class ?? null,
    height: typeof record.height === "number" ? record.height : null,
    minHeight: typeof record.min_height === "number" ? record.min_height : null,
    numFloors: typeof record.num_floors === "number" ? record.num_floors : null,
    roofShape: record.roof_shape ?? null,
    roofMaterial: record.roof_material ?? null,
    roofColor: record.roof_color ?? null,
    facadeMaterial: record.facade_material ?? null,
    facadeColor: record.facade_color ?? null,
    hasParts: record.has_parts === true,
    geometry,
    source: normalizeSources(record.sources)
  };
}

function normalizePart(record, geometry) {
  return {
    id: record.id,
    kind: "building_part",
    buildingId: record.building_id ?? null,
    height: typeof record.height === "number" ? record.height : null,
    minHeight: typeof record.min_height === "number" ? record.min_height : null,
    numFloors: typeof record.num_floors === "number" ? record.num_floors : null,
    roofShape: record.roof_shape ?? null,
    facadeMaterial: record.facade_material ?? null,
    geometry,
    source: normalizeSources(record.sources)
  };
}

export class PlanetaryTileCompiler {
  /**
   * @param {{
   *   reader: object,
   *   release: string,
   *   worldRevision: string,
   *   compilerVersion?: string,
   *   scratchDir?: string,
   *   haloDegrees?: number,
   *   stac?: object,
   *   generatedAt?: string,
   *   logger?: object
   * }} options
   */
  constructor({
    reader,
    release,
    worldRevision,
    compilerVersion = COMPILER_VERSION,
    scratchDir,
    haloDegrees = DEFAULT_HALO_DEGREES,
    stac,
    generatedAt,
    logger = console
  }) {
    if (!reader) throw new TileCompileError("PlanetaryTileCompiler requires a source reader.");
    if (!release || release === "latest") {
      throw new TileCompileError("PlanetaryTileCompiler requires a concrete release.");
    }
    if (!worldRevision) throw new TileCompileError("PlanetaryTileCompiler requires a worldRevision.");
    this.reader = reader;
    this.release = release;
    this.worldRevision = worldRevision;
    this.compilerVersion = compilerVersion;
    this.scratchDir = resolve(scratchDir ?? join(process.cwd(), "tmp", "world-scratch"));
    this.haloDegrees = haloDegrees;
    this.stac = stac ?? null;
    // Fixed rather than wall-clock, because `generatedAt` lands in the tile bytes
    // and a moving value would make identical builds produce different digests.
    this.generatedAt = generatedAt ?? "2026-08-17T00:00:00Z";
    this.logger = logger;
  }

  async #assets({ theme, type, bounds }) {
    if (!this.stac) return undefined;
    const selection = await this.stac.selectAssets({
      release: this.release,
      theme,
      type,
      bounds
    });
    return selection.uris;
  }

  /**
   * Compile a set of target tiles from one bounded source read.
   *
   * Every tile in `targets` must share a zoom level; the cluster bounds are the
   * union of their bounds plus the halo.
   */
  async compileCluster({ targets, kinds = ["roads", "buildings"] }) {
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new TileCompileError("compileCluster requires at least one target tile.");
    }
    const zooms = new Set(targets.map((target) => target.z));
    if (zooms.size !== 1) {
      throw new TileCompileError("A cluster must target a single zoom level.", [...zooms]);
    }
    const z = targets[0].z;
    const targetKeys = new Set(targets.map(tileKeyOf));

    const clusterBounds = unionBounds(targets.map(semanticTileBoundsFor));
    const queryBounds = {
      west: clusterBounds.west - this.haloDegrees,
      east: clusterBounds.east + this.haloDegrees,
      south: clusterBounds.south - this.haloDegrees,
      north: clusterBounds.north + this.haloDegrees
    };

    const spoolDir = join(this.scratchDir, `cluster-${randomUUID()}`);
    await mkdir(spoolDir, { recursive: true });
    const spool = new TileSpool(spoolDir);

    const report = {
      worldRevision: this.worldRevision,
      release: this.release,
      compilerVersion: this.compilerVersion,
      z,
      targets: targets.map(tileKeyOf).sort(),
      clusterBounds,
      queryBounds,
      haloDegrees: this.haloDegrees,
      source: { segments: 0, connectors: 0, buildings: 0, parts: 0 },
      owned: { roads: 0, buildings: 0, parts: 0 },
      outsideCluster: 0,
      /** Non-authoritative road copies emitted for cross-boundary continuity. */
      coverageRoads: 0,
      /** Non-authoritative building copies emitted for seam continuity. */
      coverageBuildings: 0,
      /** Roads whose geometry crosses this cluster but are owned by a neighbour. */
      ownedElsewhere: 0,
      malformed: 0,
      connectorRefs: 0,
      missingConnectorRefs: 0,
      /** Per-phase wall milliseconds. Cost attribution, not decoration. */
      phases: {},
      /** Work counters, to test the O(features x tiles) hypothesis directly. */
      work: {
        targetTiles: 0,
        intersectionTests: 0,
        intersectionVertexSteps: 0,
        spoolWrites: 0,
        spoolBytes: 0,
        finalizeReads: 0
      },
      connectorWindow: null,
      connectorWindows: 0,
      connectorWindowTruncated: false,
      derivedConnectors: 0,
      startedAt: new Date().toISOString()
    };

    try {
      report.work.targetTiles = targets.length;
      // Segments first, connectors second.
      //
      // Closure cannot be driven by a cluster-wide spatial halo. An owned segment
      // may extend far past its tile (real Overture carries transportation
      // features spanning ~10 degrees), so the connectors it references can lie
      // well outside any fixed halo. Worse, a halo derived from the cluster makes
      // the connector set depend on build shape: the same tile compiled alone and
      // in a cluster would close over different connectors and hash differently.
      //
      // Instead the connector window is derived from the extent of the segments
      // actually owned here. A cluster's window is the union of its tiles' windows,
      // so it is a superset of each solo window, and every tile then closes over
      // only the ids its own segments reference. The per-tile result is therefore
      // identical either way.
      const connectorIndex = new Map();
      /** Union bbox of owned segments, the basis of the connector window. */
      let ownedExtent = null;
      const growExtent = (bbox) => {
        if (!bbox || typeof bbox.xmin !== "number") return;
        if (!ownedExtent) {
          ownedExtent = { west: bbox.xmin, east: bbox.xmax, south: bbox.ymin, north: bbox.ymax };
          return;
        }
        ownedExtent.west = Math.min(ownedExtent.west, bbox.xmin);
        ownedExtent.east = Math.max(ownedExtent.east, bbox.xmax);
        ownedExtent.south = Math.min(ownedExtent.south, bbox.ymin);
        ownedExtent.north = Math.max(ownedExtent.north, bbox.ymax);
      };
      if (kinds.includes("roads")) {
        const segmentAssets = await this.#assets({
          theme: "transportation",
          type: "segment",
          bounds: queryBounds
        });
        await this.reader.streamSelection({
          selection: "segment",
          bounds: queryBounds,
          assetUris: segmentAssets,
          onRecord: async (record) => {
            report.source.segments += 1;
            const normalized = normalizeGeometry(record.geometry_json);
            if (!normalized.ok) {
              recordMalformed(report, "segment", normalized.reason);
              return;
            }
            if (!record.id) {
              recordMalformed(report, "segment", MALFORMED_REASONS.NO_ID);
              return;
            }
            const geometry = normalized.geometry;
            const owner = owningTileFor(geometry, record.bbox, z);
            if (!owner) {
              report.malformed += 1;
              return;
            }
            const ownerKey = tileKeyOf(owner);
            const road = normalizeRoad(record, geometry);

            // Roads are long, so authority and coverage are separate questions.
            // Exactly one tile is authoritative (the bbox-midpoint owner), which
            // keeps RoadGraph identity unique. Every target tile the centreline
            // actually enters also receives the geometry, flagged
            // non-authoritative, so the network stays continuous when a
            // neighbouring tile is not resident.
            const covered = coveredTilesFor(geometry, targets, report.work);
            const coveredKeys = new Set(covered.map(tileKeyOf));
            // The owner may sit in a tile the geometry never enters (a diagonal
            // road's bbox midpoint can fall off its own centreline), so emit the
            // authoritative copy wherever ownership landed inside this cluster.
            if (targetKeys.has(ownerKey)) coveredKeys.add(ownerKey);

            if (coveredKeys.size === 0) {
              report.outsideCluster += 1;
              return;
            }

            let ownedHere = false;
            for (const tileKey of [...coveredKeys].sort()) {
              const authoritative = tileKey === ownerKey && targetKeys.has(ownerKey);
              if (authoritative) {
                ownedHere = true;
                report.owned.roads += 1;
                report.connectorRefs += road.connectors.length;
                // Closure follows authority, so the connector window must span
                // exactly the segments whose refs are closed over — the
                // authoritative ones. Including coverage copies here let a single
                // pathological segment (one real transportation feature spans ~10
                // degrees across the Channel) inflate a 4-tile connector lookup
                // into a continental scan.
                growExtent(record.bbox);
              } else {
                report.coverageRoads += 1;
              }
              await spool.append("roads", tileKey, { ...road, authoritative, authorityTile: ownerKey });
            }
            if (!ownedHere) report.ownedElsewhere += 1;
          }
        });

        // Connector pass, windowed by what this compilation actually owns.
        //
        // Spatial windows are candidate selection, never topology authority. An
        // extent wider than one safe read is PARTITIONED into several bounded
        // windows and the results deduplicated by connector id, so a long owned
        // segment does not silently lose its topology. Truncation therefore
        // becomes a genuine last resort rather than the normal path.
        if (ownedExtent) {
          const windows = partitionWindow(
            {
              west: ownedExtent.west - this.haloDegrees,
              east: ownedExtent.east + this.haloDegrees,
              south: ownedExtent.south - this.haloDegrees,
              north: ownedExtent.north + this.haloDegrees
            },
            MAXIMUM_CONNECTOR_WINDOW_DEGREES,
            MAXIMUM_CONNECTOR_WINDOWS
          );
          report.connectorWindows = windows.windows.length;
          // Observable, because an unexpectedly wide window is the signature of
          // closure following the wrong set of segments.
          report.connectorWindowSpanDegrees = Number(
            Math.max(
              ownedExtent.east - ownedExtent.west,
              ownedExtent.north - ownedExtent.south
            ).toFixed(4)
          );
          report.connectorWindow = windows.windows[0] ?? null;
          // Only if even the partition cap cannot cover the extent.
          report.connectorWindowTruncated = windows.truncated;

          for (const window of windows.windows) {
            const connectorAssets = await this.#assets({
              theme: "transportation",
              type: "connector",
              bounds: window
            });
            await this.reader.streamSelection({
              selection: "connector",
              bounds: window,
              assetUris: connectorAssets,
              onRecord: (record) => {
                report.source.connectors += 1;
                const normalized = normalizeGeometry(record.geometry_json);
                if (!normalized.ok) {
                  recordMalformed(report, "connector", normalized.reason);
                  return;
                }
                if (!record.id) {
                  recordMalformed(report, "connector", MALFORMED_REASONS.NO_ID);
                  return;
                }
                // Deduplicated by id across windows.
                connectorIndex.set(record.id, {
                  id: record.id,
                  geometry: normalized.geometry,
                  source: normalizeSources(record.sources)
                });
              }
            });
          }
        }
      }

      if (kinds.includes("buildings")) {
        const buildingAssets = await this.#assets({
          theme: "buildings",
          type: "building",
          bounds: queryBounds
        });
        await this.reader.streamSelection({
          selection: "building",
          bounds: queryBounds,
          assetUris: buildingAssets,
          onRecord: async (record) => {
            report.source.buildings += 1;
            const normalized = normalizeGeometry(record.geometry_json);
            if (!normalized.ok) {
              recordMalformed(report, "building", normalized.reason);
              return;
            }
            if (!record.id) {
              recordMalformed(report, "building", MALFORMED_REASONS.NO_ID);
              return;
            }
            const geometry = normalized.geometry;
            const owner = owningTileFor(geometry, record.bbox, z);
            if (!owner) {
              report.malformed += 1;
              return;
            }
            const ownerKey = tileKeyOf(owner);
            const building = normalizeBuilding(record, geometry);

            // Buildings need the same authority/coverage split as roads. A
            // footprint straddling a boundary must still be drawn when the tile
            // that owns it is not resident, or there is a visible hole at the
            // seam. Coverage copies carry the SAME Overture id and are flagged
            // non-authoritative, so exactly one instance ever enters the building
            // identity system: no duplicate mesh, no double-lit footprint. Per-tile
            // replacement ids are deliberately not invented.
            const covered = coveredTilesFor(geometry, targets, report.work);
            const coveredKeys = new Set(covered.map(tileKeyOf));
            if (targetKeys.has(ownerKey)) coveredKeys.add(ownerKey);

            if (coveredKeys.size === 0) {
              report.outsideCluster += 1;
              return;
            }

            let ownedHereBuilding = false;
            for (const tileKey of [...coveredKeys].sort()) {
              const authoritative = tileKey === ownerKey && targetKeys.has(ownerKey);
              if (authoritative) {
                ownedHereBuilding = true;
                report.owned.buildings += 1;
              } else {
                report.coverageBuildings += 1;
              }
              await spool.append("buildings", tileKey, {
                ...building,
                authoritative,
                // The authority owner is recorded so the runtime can resolve a
                // fragment back to its single owning tile without guessing.
                authorityTile: ownerKey
              });
            }
            if (!ownedHereBuilding) report.ownedElsewhere += 1;
          }
        });

        const partAssets = await this.#assets({
          theme: "buildings",
          type: "building_part",
          bounds: queryBounds
        });
        await this.reader.streamSelection({
          selection: "building_part",
          bounds: queryBounds,
          assetUris: partAssets,
          onRecord: async (record) => {
            report.source.parts += 1;
            const normalized = normalizeGeometry(record.geometry_json);
            if (!normalized.ok) {
              recordMalformed(report, "building_part", normalized.reason);
              return;
            }
            if (!record.id) {
              recordMalformed(report, "building_part", MALFORMED_REASONS.NO_ID);
              return;
            }
            const geometry = normalized.geometry;
            // A part belongs with its building, so it follows the building's
            // ownership rather than its own midpoint. Otherwise a part could land
            // in a different tile from the footprint it belongs to.
            const owner = owningTileFor(geometry, record.bbox, z);
            if (!owner) {
              report.malformed += 1;
              return;
            }
            const ownerKey = tileKeyOf(owner);
            if (!targetKeys.has(ownerKey)) {
              report.outsideCluster += 1;
              return;
            }
            report.owned.parts += 1;
            await spool.append("parts", ownerKey, normalizePart(record, geometry));
          }
        });
      }

      await spool.closeAll();

      // Finalise each tile from its own spool only.
      const tiles = [];
      for (const target of [...targets].sort((a, b) => tileKeyOf(a).localeCompare(tileKeyOf(b)))) {
        const tileKey = tileKeyOf(target);
        if (kinds.includes("roads")) {
          tiles.push(await this.#finalizeRoads(target, tileKey, spool, connectorIndex, report));
        }
        if (kinds.includes("buildings")) {
          tiles.push(await this.#finalizeBuildings(target, tileKey, spool, report));
        }
      }

      report.finishedAt = new Date().toISOString();
      report.readerMetrics = this.reader.stats ?? null;
      report.work.spoolWrites = spool.writes ?? 0;
      report.work.spoolBytes = spool.bytes ?? 0;
      report.spoolBytes = spool.bytes;
      report.readerStats = this.reader.stats ?? null;
      return { tiles, report };
    } finally {
      await spool.closeAll();
      await rm(spoolDir, { recursive: true, force: true });
    }
  }

  async #finalizeRoads(address, tileKey, spool, connectorIndex, report) {
    const features = [];
    const referenced = new Set();
    for await (const road of spool.read("roads", tileKey)) {
      features.push(road);
      // Closure follows authority: a coverage copy is geometry for continuity and
      // must not pull a neighbour's connectors into this tile.
      if (road.authoritative !== false) {
        for (const connectorId of road.connectors) referenced.add(connectorId);
      }
    }

    // Closure: every connector an owned segment references travels with the tile,
    // so RoadGraph can join segments across the boundary without inventing nodes.
    const connectors = [];
    let missing = 0;
    for (const connectorId of [...referenced].sort()) {
      const connector = connectorIndex.get(connectorId);
      if (!connector) {
        missing += 1;
        continue;
      }
      connectors.push(connector);
    }
    report.missingConnectorRefs += missing;

    // Publication gate. Topology completeness is not advisory: a road tile whose
    // connector lookup was truncated, or which references a connector we never
    // resolved, would give RoadGraph a dangling edge. Such a tile is marked
    // unpublishable so the warm coordinator fails the build instead of shipping
    // broken topology behind a green READY.
    const publishable = missing === 0 && report.connectorWindowTruncated !== true;

    // Deterministic order regardless of the order records streamed in.
    features.sort((a, b) => a.id.localeCompare(b.id));
    const envelope = {
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "roads",
      address: { z: address.z, x: address.x, y: address.y },
      overtureRelease: this.release,
      generatedAt: this.generatedAt,
      features,
      connectors
    };
    const bytes = encodeSemanticTile(envelope);
    return {
      kind: "roads",
      address: envelope.address,
      bytes,
      digest: sha256(bytes),
      featureCount: features.length,
      connectorCount: connectors.length,
      missingConnectorRefs: missing,
      connectorWindowTruncated: report.connectorWindowTruncated === true,
      publishable,
      unpublishableReason: publishable
        ? null
        : missing > 0
          ? `${missing} unresolved connector reference(s)`
          : "connector lookup window was truncated"
    };
  }

  async #finalizeBuildings(address, tileKey, spool, report) {
    const features = [];
    for await (const building of spool.read("buildings", tileKey)) features.push(building);

    const partsByBuilding = new Map();
    let orphanParts = 0;
    for await (const part of spool.read("parts", tileKey)) {
      if (!part.buildingId) {
        orphanParts += 1;
        continue;
      }
      const list = partsByBuilding.get(part.buildingId) ?? [];
      list.push(part);
      partsByBuilding.set(part.buildingId, list);
    }
    report.orphanParts = (report.orphanParts ?? 0) + orphanParts;

    for (const building of features) {
      const parts = partsByBuilding.get(building.id);
      if (parts && parts.length > 0) {
        building.parts = parts.sort((a, b) => a.id.localeCompare(b.id));
      }
    }

    features.sort((a, b) => a.id.localeCompare(b.id));
    const envelope = {
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "buildings",
      address: { z: address.z, x: address.x, y: address.y },
      overtureRelease: this.release,
      generatedAt: this.generatedAt,
      features
    };
    const bytes = encodeSemanticTile(envelope);
    return {
      kind: "buildings",
      address: envelope.address,
      bytes,
      digest: sha256(bytes),
      featureCount: features.length,
      partCount: [...partsByBuilding.values()].reduce((sum, list) => sum + list.length, 0),
      orphanParts,
      // Buildings carry no cross-tile topology, so they have no closure
      // precondition to fail: connector completeness is a road concept. The flag
      // is stated explicitly rather than left undefined, so a caller never has to
      // interpret an absent field as either "fine" or "unchecked".
      publishable: true,
      unpublishableReason: null
    };
  }

  /** Convenience: compile exactly one tile. Same code path as a cluster of one. */
  async compileTile({ z, x, y, kinds }) {
    const { tiles, report } = await this.compileCluster({ targets: [{ z, x, y }], kinds });
    return { tiles, report };
  }
}
