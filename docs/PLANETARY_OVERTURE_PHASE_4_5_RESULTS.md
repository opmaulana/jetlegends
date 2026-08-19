# Planetary Overture Phase 4.5 — Results

Evidence for the global-capable Overture civilization system. Stages are recorded
as they are certified; nothing here is claimed before it is measured.

## Two performance concepts, never combined

Phase 4.5 measures two different things that must not be merged into one
"compiler speed" number.

| Label                 | What it measures                                                                         | Decides                      |
| --------------------- | ---------------------------------------------------------------------------------------- | ---------------------------- |
| **LOCAL-WARM/STABLE** | compiler and query architecture efficiency, reading source objects already on local disk | implementation shape         |
| **REMOTE-COLD**       | first acquisition of source objects from public Overture                                 | Stage 3 spawn/prewarm policy |

The Stage 2B.1 source-transport finding, stated precisely: **the same
source-backed workload can execute in seconds once the source Parquet objects are
local, while first remote acquisition of those same objects can take many
minutes.** Identical objects, identical output. This is evidence that cold source
transport dominates first-build latency — it is _not_ a compiler speedup.

## Stage 2A — release and source reader: PASS

- STAC is the release/source authority; the human-readable release calendar is
  never consulted at runtime (it lagged the live state).
- Release discovery resolved `2026-07-22.0`, schema `1.18.0`.
- A release pruned upstream (`2026-06-17.0`) is correctly refused rather than
  pinned.
- Schema validation compares required against published columns and names the
  exact incompatible field. Release `2026-07-22.0` replaced transportation's
  scalar `level` with `level_rules`; this failed closed and was adapted
  explicitly rather than papered over.
- Source reads stream: DuckDB writes NDJSON to scratch and Node consumes it one
  record at a time, so no result set is materialised in JS.

## Stage 2B — real multi-tile compilation: PASS

Two tiles at z13 over Heathrow, compiled from live Overture.

| Measure                            | Value                                                              |
| ---------------------------------- | ------------------------------------------------------------------ |
| source                             | 17,030 segments · 53,294 connectors · 33,601 buildings · 202 parts |
| authoritative                      | 5,666 roads · 5,492 buildings · 19 parts                           |
| coverage                           | 165 roads · 102 buildings                                          |
| malformed                          | 0                                                                  |
| connector refs                     | 17,439, `missingConnectorRefs` 0, not truncated                    |
| cross-boundary roads               | 45, sampled road holds exactly 1 authority                         |
| duplicate authoritative identities | 0                                                                  |
| output                             | 9,254,215 bytes across 4 tiles                                     |
| determinism                        | solo == clustered == repeat, each tile asserted non-empty first    |

### Defects this stage found, all invisible to fixtures

1. **All 106,843 records rejected.** `geometry_json` arrives from DuckDB's
   `COPY (FORMAT JSON)` already parsed, not as a string. Eight empty tiles were
   produced and still reported success — and empty tiles hash identically, so a
   determinism check passed vacuously. Normalization is now centralised and
   records a typed reason per selection.
2. **Bbox-midpoint ownership was unsound.** A real transportation segment spans
   xmin −8.33 to xmax 1.58 with a centreline across the Channel; its bbox midpoint
   falls in open water, in a tile the line never enters. Ownership now anchors on
   the first vertex, which always lies on the geometry.
3. **Connector closure depended on cluster shape.** Closure driven by a
   cluster-wide spatial halo made the same tile close over different connectors
   alone versus clustered — identical features, different digests. Closure now
   follows authority, windowed by the extent of authoritative segments only.

## Stage 2B.1 — execution strategy: PASS

Remote S3 could not support a microbenchmark: interleaved repetitions of
byte-identical queries swung 4–5× within a single variant. Four mechanisms
inferred from that noise failed to reproduce. Measurement moved to a verified
local copy of the exact selected source objects.

**LOCAL-WARM/STABLE**, median of 5 interleaved rotated repetitions, spreads
1.0–1.1×. Totals across all four selections:

| variant                         | total     |
| ------------------------------- | --------- |
| per-tile sequential             | 1.4 s     |
| **C — one enclosing rectangle** | **0.8 s** |
| D — `A OR B` predicates         | 0.8 s     |
| E — both queries in one session | 1.1 s     |

**Selected: strategy C.** Tied fastest, one predicate that does not grow with
tile count, and it returns the deduplicated union rather than double-counted
per-tile results. Gated through the full compiler: solo == clustered == repeat.

## Stage 2C — dense London scaling: PASS

48 tiles at z13, `x 4085..4096 × y 2724..2727`, lon −0.4834…0.0439, lat
51.3992…51.5087 — **36.6 × 12.1 km**, covering Heathrow, Richmond, Chelsea,
Westminster, Canary Wharf, Battersea, Clapham and Brixton, with repeated Thames
crossings and the building-part seam at 51.48.

Compiled entirely from the verified local source cache. **Timed compiles made
zero network requests**, asserted by a tripwire on outbound socket connects, not
assumed.

### Controlled scaling series

|                    |   SMALL |    MEDIUM |      FULL | 8→48 |
| ------------------ | ------: | --------: | --------: | ---: |
| tiles              |       8 |        24 |        48 | 6.0× |
| bbox area (deg²)   |  0.0096 |    0.0289 |    0.0578 | 6.0× |
| source records     | 334,704 | 1,136,280 | 1,821,912 | 5.4× |
| compile seconds    |     7.3 |      27.8 |      65.7 | 9.0× |
| Node peak RSS (MB) |     612 |       851 |     1,190 | 1.9× |
| JLST bytes         |  54.8 M |   223.5 M |   490.3 M | 9.0× |
| network attempts   |       0 |         0 |         0 |    — |

Whole-process peak, `/usr/bin/time -l`: **1.893 GB**. The 1,190 MB figure is
specifically sampled Node RSS and is not the whole-process number.

**Compilation growth was broadly consistent with emitted-output growth and showed
no evidence of superlinear algorithmic blow-up across the tested 8→24→48 tile
series.** Time grew 9.0× against 9.0× output bytes and 5.4× source records; the
gap between records and time is accounted for by density, since the tiles added
at FULL are central London and yield more authoritative output per source record.

**Memory growth remained substantially sublinear relative to source-record and
output growth over the tested scale** — 1.9× RSS against 5.4× source records and
9.0× output. Had streaming regressed into accumulate-then-partition, RSS would
have tracked total records. 669,329 spool writes moved 434 MB through disk rather
than heap.

### Full-region correctness

| Measure                            | Value                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------ |
| source                             | 261,419 segments · 850,949 connectors · 694,378 buildings · 15,166 parts |
| authoritative                      | 174,293 roads · 477,175 buildings · 7,986 parts                          |
| coverage                           | 5,372 roads · 4,503 buildings                                            |
| connector refs                     | 516,611, `missingConnectorRefs` **0**, 1 window, not truncated           |
| malformed                          | **0**                                                                    |
| orphanParts                        | **0**                                                                    |
| cross-boundary roads               | **4,358**, sampled road holds exactly 1 authority                        |
| duplicate authoritative identities | **0** road, **0** building, across 651,468 features                      |
| output                             | 96 objects, 490,269,933 bytes; p50 4.72 MB, p95 10.63 MB, max 11.67 MB   |
| publishable                        | all road and all building tiles                                          |

### Determinism

- Full-cluster repeat: **byte-identical across all 96 tiles**.
- Solo == cluster for the road-heaviest tile (4093/2724), the building-heaviest
  (4094/2725) and the western seam (4085/2724), both kinds each.

Strategy C is therefore certified for dense metropolitan compilation **at the
tested 48-tile scale**. This is not a claim about arbitrary continent-sized
rectangles; composing larger areas is Stage 2D's question.

### Cache boundaries are not geographic limits

The tested region stops where the _local benchmark cache_ stops, not where the
compiler or Overture coverage stops:

- **North: 51.5087°** — the City of London requires segment part `00051`, uncached.
- **East: 0.0439°** — further east requires a third building part.

Both are one acquisition away. "Dense London tested" must not be read as a
geographic ceiling for Jet Legends.

### Cache closure cannot be inferred from extent

Overture parts overlap, and each theme partitions differently, so the geographic
extent of cached files does not predict which objects a bbox will select. During
region selection a segment part advertising coverage to 6.25°E was already
cached, yet the eastward limit was set at 0.0879°E by a _building_ part.

Closure is therefore decided by running the real source-selection logic and
comparing exact object keys against the cache manifest. That check is available
as an operator tool:

```
npm run world:check-cache-closure -- --bbox=-0.52,51.39,0.04,51.51
npm run world:check-cache-closure -- --tiles=13/4085/2724,13/4086/2724
```

Exit codes: `0` cache-closed, `1` not closed (missing objects listed), `2` usage
error. It downloads nothing; it is inspection and planning only.

## Benchmark source cache

`tmp/world-source-cache` holds only the exact Parquet objects selected for the
tested regions — 9 objects, 4,482 MB — with source URI, release, local path,
bytes, SHA-256, remote `ContentLength`/`ETag` and retrieval timestamp recorded
per object. It is gitignored worker scratch: **not a mirror, not a source of
truth, and never an implicit production source.** `local-cache` mode must be
requested by name with an explicit path, has no glob form, and raises rather than
falling back to S3 when an object is absent.

Adapter parity is verified before any timing: identical selected object keys, and
an identical canonical digest over id-sorted records (24,208 connector records,
matching digests). Parity deliberately does not require raw NDJSON byte identity,
because Parquet scans may legally emit identical records in a different order.
Byte identity is required at the final product instead, and holds.
