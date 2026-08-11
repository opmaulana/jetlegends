# Overture semantic world pipeline

The runtime never queries global GeoParquet. Operators select a concrete release with
`OVERTURE_RELEASE`, run bounded DuckDB Spatial extractions, normalize them into the Jet Legends
RoadGraph/BuildingGraph schema, then publish versioned static `z/x/y` tiles.

```sh
OVERTURE_RELEASE=2026-06-17.0 node scripts/overture/extract-overture.mjs \
  --bbox=-74.3,40.45,-73.65,41.05 --output=tmp/overture-nyc.json

OVERTURE_RELEASE=2026-06-17.0 node scripts/overture/build-semantic-tiles.mjs \
  --input=tmp/overture-nyc.json --output=public/world/v1/2026-06-17.0 \
  --level=10 --maximum-level=14 --maximum-features=20000 --format=jlst
```

`extract-overture.mjs` intentionally caps a single extraction to 12×12 degrees. A full-planet
build is an explicit regional orchestration job, never an accidental test side effect. Do not
commit production extracts or tiles; only the deterministic fixtures belong in Git.

Run each release into a fresh versioned output directory. `--maximum-features` recursively splits
dense cells through `--maximum-level`; the resulting manifest records only levels that were emitted.
JSON is for fixtures and inspection. Published data should use the deterministic `JLST` envelope.
