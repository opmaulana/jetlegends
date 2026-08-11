# Overture semantic world pipeline

The runtime never queries global GeoParquet. Operators select a concrete release with
`OVERTURE_RELEASE`, run bounded DuckDB Spatial extractions, normalize them into the Jet Legends
RoadGraph/BuildingGraph schema, then publish versioned static `z/x/y` tiles.

```sh
OVERTURE_RELEASE=2026-06-17.0 node scripts/overture/extract-overture.mjs \
  --bbox=-74.03,40.70,-73.97,40.78 --output=tmp/overture-nyc.json

OVERTURE_RELEASE=2026-06-17.0 node scripts/overture/build-semantic-tiles.mjs \
  --input=tmp/overture-nyc.json --output=public/world/v1/2026-06-17.0/nyc \
  --level=10 --maximum-level=14 --maximum-features=20000 --format=jlst
```

`extract-overture.mjs` intentionally caps a single extraction to 12×12 degrees. A full-planet
build is an explicit regional orchestration job, never an accidental test side effect. Do not
commit production extracts or tiles; only the deterministic fixtures belong in Git.

Transportation extraction first materializes the bounded roads, then closes their connector
references by exact ID inside a conservative regional halo. Always inspect
`validation-report.json`; `missingConnectorRefs` must be zero before publishing a regional build.
For a long segment whose endpoint falls outside that halo, the builder reconstructs the referenced
connector from Overture's own `connectors[].at` position along that segment and reports the count as
`derivedConnectors`; it does not invent connectivity or snap to an unrelated road.

Run each release into a fresh versioned output directory. `--maximum-features` recursively splits
dense cells through `--maximum-level`; the resulting manifest records only levels that were emitted.
JSON is for fixtures and inspection. Published data should use the deterministic `JLST` envelope.

Phase 3.5's reproducible validation boxes are pinned in `phase35-regions.json`. Each extraction
writes a sidecar containing its exact bbox, duration, release, schema, and raw record counts. The
semantic build report adds malformed counts, height/floor/roof/source coverage, adaptive levels,
tile counts, and encoded bytes. These reports are the evidence; region outputs remain uncommitted.
