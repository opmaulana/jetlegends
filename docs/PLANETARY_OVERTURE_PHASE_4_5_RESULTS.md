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

## Stage 2D-A — London → Channel → Brussels/Rotterdam corridor: PASS

2D-A certifies **composition of bounded units**, not growth of a single
Strategy-C rectangle. Ten physical compilation units were compiled independently
and then reconciled; no unit exceeds 144 target tiles.

### Source acquisition

Acquisition is split into an inspection step that decides what to fetch and an
apply step that fetches exactly that (`world:plan-source-acquisition`,
`world:acquire-source-plan`).

| Measure                 | Value                          |
| ----------------------- | ------------------------------ |
| Planned missing objects | 7                              |
| Planned missing bytes   | 4,208,228,528                  |
| Actual objects acquired | 7                              |
| Actual bytes            | exactly as planned             |
| Cache before → after    | 4.38 GB → 8.30 GB (16 objects) |
| Unit-level misses       | 12                             |
| Distinct downloads      | 7                              |

Per-unit misses summed to 12 while the distinct union was 7: neighbouring units
share source objects heavily, so summing overstates acquisition by ~70%. Shared
objects exist once in the verified cache and are reused; no per-unit copy.

Every one of the seven ~600 MB objects suffered at least one mid-transfer
truncation. **That describes this local network only and is not evidence about
same-region AWS worker transfer reliability**, which is a different measurement
not yet taken.

### Route-tile closure decides gaps, not bbox adjacency

An earlier partition derived gaps from unit bounding-box adjacency and labelled
the Channel-East → Brussels boundary a "sea gap". Computing the actual route
demand set `R` from route geometry showed a **223-tile hole**, ~200 tiles of
which were Flanders — Bruges, Ghent, Aalst — dense land, not water. A second
defect put an invented waypoint on the London→Dover strip, leaving 9 further
demand tiles uncovered.

Gaps must be derived from route geometry. The corrected partition satisfies
`R − U == 0` before compilation and `R − FINAL_CANONICAL_TILE_SET == 0` after.

### Physical units

| unit                          | tiles | vs London | ferry segments |
| ----------------------------- | ----: | --------: | -------------: |
| Rotterdam-metro               |    48 |     0.49× |             50 |
| Belgium-North                 |    51 |     0.52× |             32 |
| Brussels-metro                |    56 |     0.57× |             17 |
| Flanders-Inland               |    60 |     0.61× |              9 |
| Channel-East                  |    69 |     0.70× |            104 |
| Brabant-Approach              |    75 |     0.77× |             16 |
| Antwerp-Rotterdam             |    90 |     0.92× |             30 |
| London (certified separately) |    98 |     1.00× |              — |
| Flanders-Coast                |   132 |     1.35× |             38 |
| Channel-West                  |   144 |     1.47× |             75 |

2C certified 48 tiles and London 98; 2D-A extends the tested scale to **144
tiles (1.47× London)** while remaining in the same bounded compilation regime.

### Per-unit results

| unit              |  secs | output MB | spool MB | peak RSS MB | post-GC RSS MB | network |
| ----------------- | ----: | --------: | -------: | ----------: | -------------: | ------: |
| Rotterdam-metro   |  55.3 |       407 |      373 |        1420 |           1443 |       0 |
| Belgium-North     |  60.9 |       417 |      381 |        1356 |           1151 |       0 |
| Brussels-metro    |  46.1 |       395 |      355 |        1448 |           1294 |       0 |
| Flanders-Inland   |  41.4 |       264 |      248 |        1371 |           1096 |       0 |
| Channel-East      |   8.6 |        60 |       55 |        1159 |           1047 |       0 |
| Brabant-Approach  |  93.8 |       503 |      463 |        1300 |           1521 |       0 |
| Antwerp-Rotterdam |  74.9 |       389 |      358 |        1646 |           1511 |       0 |
| Flanders-Coast    |  86.0 |       325 |      302 |        1435 |           1126 |       0 |
| Channel-West      | 177.1 |       572 |      501 |        1846 |           1369 |       0 |

Every unit passed: CACHE-CLOSED before compile, zero remote source fallback,
`missingConnectorRefs` 0, `connectorWindowTruncated` false, `malformed` 0,
`orphanParts` 0, duplicate authority 0, all outputs publishable, repeat build
byte-identical, and representative solo tiles equal to their cluster bytes.

Each unit checkpointed its digests and metrics on passing, so a later
large-unit failure cannot invalidate or force reruns of certified smaller units.

### Cross-unit reconciliation

Overlap and touching seams are different tests. All ten adjacent pairs overlap,
so all ten take the byte-identity test.

| Check                                         | Result                                 |
| --------------------------------------------- | -------------------------------------- |
| Overlapping addresses byte-identical          | **270 addresses across 10 unit pairs** |
| Canonical objects after de-duplication        | 1,396 (230 emitted by >1 unit)         |
| `R − FINAL_CANONICAL_TILE_SET`                | **0**                                  |
| Demanded tiles with READY roads AND buildings | **562 / 562**                          |

Cross-unit authority consistency is supported by exhaustive per-unit uniqueness,
byte-identical overlap outputs across all tested shared addresses, deterministic
`owningTileFor` ownership, and direct enumeration of 301,223 identities on the
largest-overlap pair, with zero ownership-address disagreements.

The corridor's authoritative identities were **not** enumerated in full: the
disposable-output pattern retains digests rather than JLST bytes. The enumeration
below covers the largest-overlap pair only.

|                                        |  roads | buildings |
| -------------------------------------- | -----: | --------: |
| identities authoritative in both units | 68,096 |   233,127 |
| of those, owned at different addresses |  **0** |     **0** |

301,223 identities independently assigned by two separately compiled units all
resolved to the same owning address, which is direct evidence that ownership
behaves as a pure function of the feature rather than of the compilation unit.

### Memory across sequential units

**No monotonic retained-memory growth attributable to sequential corridor
compilation was observed across the nine measured units.**

Peak RSS spanned 1,159–1,846 MB with no upward trend, and post-GC RSS oscillated
independent of unit order — the 144-tile Channel-West finished below the 75-tile
Brabant-Approach. "RSS returns to baseline" is deliberately not used as a gate:
allocator and DuckDB page retention make that unsound, and these measurements
show exactly why.

### Disk

Distinct metrics, not conflated:

| Measure                        | Value                              |
| ------------------------------ | ---------------------------------- |
| Cumulative spool bytes written | 3,036 MB                           |
| Retained certified output      | 0 (disposable repeat/solo pattern) |
| Minimum filesystem free        | 24.38 GB                           |
| Free after cleanup             | 27 GB                              |
| Reserve enforced               | 8 GiB, never approached            |

Free space after cleanup (27 GB) exceeds the ~25 GB starting value because the
cleanup also removed disposable repeat/solo scratch and pre-existing benchmark
artifacts left by earlier stages. Compilation did not create free space.

Actual output totalled 3.33 GB against a 6.83 GB dense-metro-rate estimate;
water-heavy strips cost far less than metro tiles, so the estimate was an upper
bound as intended.

### Carried into 2D-B: authority evidence sidecars

To make the global authority conclusion fully enumerated rather than
invariant-backed, future compilation should emit a cheap per-tile sidecar —
tile, kind, authoritative source ids, owning z/x/y, or a sorted digest of that
partition. A later corridor can then canonicalize all unit sidecars and run a
global duplicate-id / different-owner scan without retaining hundreds of MB of
JLST output. 2D-A was not reopened or rerun for this.

### Maritime transportation is preserved

**371 ferry segments** were carried through the corridor, concentrated in the
Channel units (104 in Channel-East, 75 in Channel-West). Channel-East produced
only 60 MB from 69 tiles yet carried the most ferry transportation of any unit:
route-demand tiles over water are **sparse, not semantically empty**, and the
pipeline preserves legitimate non-road-surface transportation through maritime
areas.

### Known-empty route tiles terminate demand

A genuinely feature-empty route tile must reach an authoritative known state and
must never behave like a cache MISS. Certified on `13/4130/2740` (mid-Channel,
Dover→Calais leg) for the `buildings` kind, which is truly empty there while
roads carry ferries:

| Property                                               | Result                                         |
| ------------------------------------------------------ | ---------------------------------------------- |
| Valid deterministic empty JLST                         | 197 bytes, 0 features                          |
| Published through the normal warm/compile/publish path | yes                                            |
| `WorldTileState`                                       | READY                                          |
| Availability reports                                   | READY                                          |
| Distinguishable from MISSING/unbuilt                   | UNKNOWN before; object present vs absent after |
| Second warm request                                    | **0 builds queued**                            |
| Source-network requests                                | 0                                              |
| Decoder                                                | accepts, reports zero features                 |
| Independently regenerated                              | byte-identical                                 |

No new state was introduced: READY plus a valid empty JLST already provides these
semantics.
