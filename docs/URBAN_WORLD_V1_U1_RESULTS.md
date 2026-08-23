# Urban World V1 — U1 Compiled-Basic Results

## Decision

Urban World V1 starts from shipping commit `919a0b99e3fa054189367d831e5080bc881409fb` on the isolated
`codex/world-city-v1-urban-grammar` branch. The experimental
`codex/perf-v7-ground-classification` branch is not in this branch's ancestry.

U1 is deliberately data-only. It preserves the existing cuboid renderer and adds the compiler/runtime
contract needed to test richer buildings without mixing geometry, façade, night, or grounding costs.
The product default remains `VITE_URBAN_MODE=legacy`.

## What the source audit found

The checked-in `world:urban-audit` command reads both planetary flat-feature JLST and regional
graph-tile JLST. Its output is canonically ordered, distinguishes `UNAVAILABLE` from a real zero, and
has a worktree-independent SHA-256 digest.

The locally available regional packs are Overture `2026-06-17.0` / schema `v1.17.0`. They are a
different cohort from the July planetary corridor and must not be compared as though they were one
production revision.

| Cohort               |       Buildings |  Parts | Height | Floors |  Class | Names |
| -------------------- | --------------: | -----: | -----: | -----: | -----: | ----: |
| London               |          35,506 |  6,801 | 12.83% | 34.48% | 46.07% |    0% |
| Dubai                |          18,473 |    449 |  6.77% |  7.64% |  5.78% |    0% |
| Mumbai               |          23,639 |     35 |  0.06% |  1.87% |  3.30% |    0% |
| New York             |          28,523 | 13,131 | 98.15% | 12.46% | 24.86% |    0% |
| Tokyo                |          72,372 |    499 |  0.99% | 11.30% | 10.95% |    0% |
| Lititz rural control |           7,602 |      0 | 70.24% |  0.07% |  3.60% |    0% |
| Dar es Salaam        | **UNAVAILABLE** |      — |      — |      — |      — |     — |

The July `jl-overture-2026-07-22.0-c1` planetary cache contains 698 z13 addresses and 1,396 objects,
occupying 3,250,435,034 bytes. Building tiles account for 2,313,985,562 bytes and 3,573,077 feature
copies: 3,543,548 authoritative identities plus 29,529 coverage copies. No authoritative ID is
duplicated.

Planetary metadata coverage is sparse: height 17.28%, floors 7.12%, class 46.92%, roof shape 2.51%,
and façade material 0.61%. All compiled copies have provenance, but c1 has zero names. An exact raw
source check over the July London compilation unit found 42,907 primary names while its compiled
tiles contain none, proving a compiler retention bug rather than source absence.

The global compiler embedded 43,490 building parts, but the browser adapter discarded all of them.
It also discarded names and authority metadata. These losses are fixed in the c2 compiled-basic
contract; c1 runtime bytes and its immutable cache are untouched.

## SynthCity boundary

SynthCity was inspected at pinned commit
[`5a4ee0d`](https://github.com/jeffbeene/synthcity/tree/5a4ee0dd231ce06653a2a9776ed2e36137918d21).
The useful ideas are its compact reusable family vocabulary, correlated seeded fields for structural
choices, sparse rare details, emissive-first night treatment, and
[bounded ten-light pool](https://github.com/jeffbeene/synthcity/blob/5a4ee0dd231ce06653a2a9776ed2e36137918d21/src/index.js#L263-L283).
Its actual implementation remains a flat local Three.js
[cell grid](https://github.com/jeffbeene/synthcity/blob/5a4ee0dd231ce06653a2a9776ed2e36137918d21/src/classes/Generator.js#L32-L75):
assets are cached in
[`AssetManager.js`](https://github.com/jeffbeene/synthcity/blob/5a4ee0dd231ce06653a2a9776ed2e36137918d21/src/classes/AssetManager.js#L167-L292),
the family thresholds live in
[`GeneratorItem_CityBlock.js`](https://github.com/jeffbeene/synthcity/blob/5a4ee0dd231ce06653a2a9776ed2e36137918d21/src/classes/GeneratorItem_CityBlock.js#L24-L194),
and its ground is a
[planar mesh](https://github.com/jeffbeene/synthcity/blob/5a4ee0dd231ce06653a2a9776ed2e36137918d21/src/classes/AssetManager.js#L179-L180)
rather than Cesium terrain. It is evidence for grammar and pooling, not evidence for terrain clamp or
classification performance.

## U1 contract

Compiler versions now have one canonical byte schema: c1 is always `legacy`, while c2 is always
`compiled-basic`. Runtime `archetypes` and `full` remain presentation choices and cannot mint a
second payload under the same immutable revision. The c2 compiler:

- retains canonical primary names and extended source provenance;
- retains `authoritative`, `authorityTile`, and `hasParts`;
- derives a fixed part-query closure from each parent extent rather than assigning by the part
  centroid or the shape of the compilation cluster;
- copies nested parts with each c2 parent coverage copy so one stable ID cannot receive two different
  descriptors;
- emits descriptor version `u1` with footprint metrics, use class, morphology, bounded geometry
  archetype, geometry path, deterministic district/material/façade/window/detail seeds, importance,
  flags, and optional landmark match;
- keeps default c1 normalization and tile envelopes unchanged.

Each c2 building envelope carries `urbanCompilerVersion=u1` and `urbanMode=compiled-basic`. A
validated adapter adds an explicit tile capability only when both that marker and a manifest-gated
nonlegacy mode are present; missing markers or incomplete c2 descriptors reject the object instead
of silently downgrading it. Compiled urban manifests are global-addressable only, so an indexed
regional pack cannot bypass that adapter. An old regional or c1 tile therefore cannot be
reinterpreted by an environment-variable mistake.
Nested parts enter the existing `BuildingGraph`, whose identity lifecycle now prefers the
authoritative resident owner and falls back to a coverage owner when required. Every c2-capable U1
mode keeps those parts semantic-only and renders/admission-batches the same parent set as c1;
`archetypes` and `full` do not activate geometry before U2 exists. There is no parallel urban graph,
chunk manager, or night engine. Descriptor, landmark, and archetype-bucket telemetry is cached with
admission identity data rather than rescanning a dense tile on every refresh, and public flight
telemetry reports the effective manifest-gated mode rather than only the requested environment mode.

The landmark registry matches source ID first, then name plus coordinate, then a deliberately tight
geometry fallback only for nameless legacy candidates. London Eye, Empire State Building, and One
World Trade Center carry locally verified Overture UUIDs; unverified hero IDs were not guessed. The
registry exposes an active-owner exclusion predicate, but U1 does not wire a hero asset lifecycle or
alter geometry. U1 entries use `SOURCE_GEOMETRY`, so a future handoff cannot create an asset-dependent
landmark hole.

## Gates

| Mode             | Compiled descriptors | New geometry    | Landmark protection | Default |
| ---------------- | -------------------- | --------------- | ------------------- | ------- |
| `legacy`         | No                   | No              | No                  | Yes     |
| `compiled-basic` | Yes                  | No              | Yes                 | No      |
| `archetypes`     | Yes                  | Reserved for U2 | Forced on           | No      |
| `full`           | Yes                  | Reserved        | Forced on           | No      |

Individual environment gates exist for compiled tiles, archetypes, exact footprints, rooftop
details, night façades, signs, landmarks, and regional profiles. `VITE_URBAN_MODE` is the
authoritative upward gate; individual switches can isolate or disable layers but cannot promote
`legacy`. Disabling `urban.enabled` disables all dependent gates. Archetypes cannot be enabled with
landmark protection off.

## Verification boundary

U1 tests cover deterministic cross-reload descriptors, area-weighted footprint metrics, part-aware
morphology, capped instanced buckets, protected exact/landmark paths, landmark false-positive guards,
verified source-ID matching, feature-gate invariants, pinned pre-U1 c1 fixture digests, canonical c2
build determinism, parent-based part ownership, authority/coverage activation and unload order,
alone-versus-cluster part closure, canonical extended-provenance ordering,
compiler-to-adapter part/name/authority retention, corrupt-object and indexed-c2 rejection,
materializer resume-after-conflict behavior, c2 road digest certification, regional and planetary
audit envelopes, portable audit digests, public effective-mode telemetry, and legacy blueprint
overhead.

This slice does **not** claim a new visual or frame-time result. `npm run world:materialize:urban-u1`
derives `jl-overture-2026-07-22.0-c2` in a separate cache from the verified local source/address set;
it validates compiler-envelope coherence, overlap identity, resumable unit evidence, and zero network
access. Certified c1 digests still gate unchanged road bytes, but do not pretend to certify changed
c2 building bytes. A runtime manifest is written atomically only after every unit and release gate is
green. That revision must then be replayed against U0 on identical routes. U2 must not begin until
U0/U1 show identical building geometry, no new admission or upload storms, bounded heap, and no
landmark duplication.

One existing render debt is intentionally held constant in U1: coverage footprints are admitted per
resident tile even though `BuildingGraph` now has one authority-ranked semantic identity. Before U2
changes silhouettes, render ownership must prefer the resident authority and otherwise choose one
deterministic coverage fallback, with both adjacent-tile unload orders tested. Removing that overdraw
inside U1 would confound the data-only comparison.

## U2 decision gate

The smallest visible follow-up is six capped instanced silhouette buckets per chunk: low-rise/gabled,
perimeter, warehouse, slab, podium tower, and setback tower. It should replace only the current simple
chunk builder behind `urban.mode=archetypes`; exact irregular footprints, premium OSM handoff, and
landmark source geometry stay on their existing paths. Actual Cesium command counts—not glTF node
counts—decide whether the slice passes.

JLUB, compiler-side terrain elevation, façade rewrites, rooftop details, signs, authored hero assets,
and synthetic-settlement replacement remain later causal cells. JLST remains the semantic truth for
U1; a future JLUB should be a separately versioned derived render artifact, never an overloaded c1
payload.
