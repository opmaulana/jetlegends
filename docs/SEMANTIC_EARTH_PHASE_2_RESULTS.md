# Semantic Earth Phase 2 — execution results

Phase 2 is an execution/fidelity pass: no global build and no new abstraction unless live records
needed it to become visible runtime geometry.

## Live data proof

- Overture release: `2026-06-17.0`; schema: `v1.17.0`.
- Manhattan proof bbox: `-74.03,40.70,-73.97,40.78`.
- Extracted from the public Overture GeoParquet release with DuckDB Spatial/httpfs: 25,432 roads,
  41,001 connector-closed records, 28,523 buildings, and 13,131 building parts.
- Adaptive JLST output: levels 11–14, 14 road tiles, 15 building tiles, zero malformed road or
  building skips. Live outputs are ignored build artifacts under `tmp/` and `public/world/`.
- The browser discovered and fixed two end-to-end-only faults: URL resolution had encoded the tile
  template braces, and a sparse missing binary tile could be mistaken for the SPA HTML fallback.

## Geometry and representation proof

- Rectangular flat buildings retain `EXT_mesh_gpu_instancing`.
- Every other suitable footprint uses the worker-built arbitrary mesh path, including Polygon,
  MultiPolygon, courtyards/holes, building parts, min-height offsets, and all five roof families.
- Dense tiles split into deterministic chunks of at most 4,096 irregular buildings before upload.
- Cesium OSM Buildings dedup uses loaded `elementType + elementId` identity. Unknown coverage stays
  procedural. A live 2,000-foot Midtown run indexed 13,134 premium identities while retaining 2,547
  procedural fill candidates.
- Near roads render as batched pavement ribbons with shoulders, markings, and junction patches;
  far/mid roads keep the cheaper ground-polyline representation.

## One-flight LOD proof

The same Midtown pose was tested in the in-app browser with clear weather and live rendering:

| Pose                  | Runtime evidence                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 38,000 ft daylight    | 12 active road tiles / 21,571 segments; 13 building tiles / 22,409 buildings; 23,823 irregular candidates; 91–93 fps after settling |
| 10,000 ft daylight    | 3 active road tiles / 7,149 segments; 3 building tiles / 2,991 buildings; worker shaders compiled without runtime errors            |
| 2,000 ft daylight     | 2 active road tiles / 4,386 segments; 2 building tiles / 2,558 buildings; near ribbons and arbitrary 3D visible; 30 fps             |
| 2,000 ft, 22:48 local | premium and procedural night both active; 1,500 deterministic road lights; window LOD weight 1.0; 30 fps                            |

The only persistent browser warnings from the verified final runs were provider/layer startup notices;
no semantic decoder, worker, GLB, road-renderer, or shader errors remained. F4 cycling also verified
all fourteen civilization isolation modes and returned to `FINAL`.

## Intentionally not claimed

This is not a planet build. Tokyo, Dubai, suburb, small-town, and rural live regional runs remain the
next data-production sequence. A compact numerical NASA radiance field also remains separate data
work; the runtime does not sample or reinterpret displayed Black Marble imagery.
