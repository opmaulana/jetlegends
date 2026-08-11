# Self-Hosted Cesium Flight World

This is the production path for a globally streamed flight world without a Cesium ion dependency.
It keeps aircraft physics independent from world rendering: Cesium may change terrain and imagery
LOD, but it must never rewrite aircraft position, velocity, attitude, altitude, or control state.

The system is refresh-aware rather than capped at 60 FPS. Auto and explicit 60/90/120/144 targets
are translated into frame-time budgets; the shared governor adjusts Cesium refinement, resolution,
semantic detail, and upload admission before allowing persistent stalls. Unsupported targets are
reported as unsustainable rather than erasing semantic coverage or changing flight physics.

## Data flow

```text
Copernicus Sentinel mosaic ──GDAL──> /imagery/{z}/{x}/{y}.jpg ─┐
                                                               ├─> Cesium globe
Copernicus DEM GeoTIFF ──GDAL + CTB──> /terrain/layer.json      │
                                  └──> /terrain/{z}/{x}/{y}.terrain

Building footprints + height/levels ─> worker chunk builder ──> instanced GLB ─> Cesium Model
Population/land-use data ────────────> density and archetype selection only ────┘
```

Copernicus elevation and imagery do **not** contain building footprints. Population density alone
cannot recover street blocks, parcel orientation, setbacks, or real tower locations; using it as
geometry is what creates the current arbitrary gold-box skyline. Feed the chunk builder real
footprints (for example, a properly attributed self-hosted OpenStreetMap or Overture-derived
dataset). GPWv4 can still decide where chunks are active and which procedural archetypes are likely.

## 1. Build Sentinel XYZ imagery

Requirements: GDAL 3.9 or newer with its Python bindings. The script accepts one georeferenced
mosaic or a directory of GeoTIFF source scenes. It warps once to Web Mercator, explicitly converts
reflectance values to RGB Byte data, builds overviews, then emits north-origin XYZ JPEGs.

```bash
MIN_ZOOM=0 \
MAX_ZOOM=14 \
PROCESSES=16 \
JPEG_QUALITY=88 \
STRETCH_MIN=0 \
STRETCH_MAX=3000 \
./scripts/geodata/build-sentinel-xyz.sh \
  /data/copernicus/sentinel-cloudless.tif \
  /srv/jet-legends/geodata/imagery
```

The stretch range is product-specific. Inspect the source with `gdalinfo -stats`; do not blindly
use `0..3000` for imagery already stored as 8-bit display RGB. Omit `STRETCH_MIN` and `STRETCH_MAX`
for an existing Byte RGB mosaic.

The result matches `UrlTemplateImageryProvider` directly:

```text
https://geo.example.com/geodata/imagery/{z}/{x}/{y}.jpg
```

## 2. Build Copernicus quantized-mesh terrain

The primary `geo-data/cesium-terrain-builder` branch produces the older heightmap format. For the
requested quantized mesh, build the `master-quantized-mesh` branch of the `ahuarte47` fork. Confirm
that `ctb-tile --help` lists the `Mesh`, `--cesium-friendly`, and `--vertex-normals` options; the
script refuses to run against an incompatible binary.

```bash
MAX_ZOOM=14 \
THREADS=16 \
GDAL_CACHEMAX_MB=8192 \
WARP_MEMORY_BYTES=4294967296 \
MESH_QUALITY_FACTOR=1.0 \
./scripts/geodata/build-copernicus-terrain.sh \
  /data/copernicus/glo30-geotiffs \
  /srv/jet-legends/geodata/terrain
```

The equivalent CTB stage, after preparing a tiled WGS84 Float32 DEM and filling NODATA, is:

```bash
ctb-tile \
  --output-format Mesh \
  --cesium-friendly \
  --vertex-normals \
  --profile geodetic \
  --thread-count 16 \
  --start-zoom 14 \
  --end-zoom 0 \
  --resampling-method cubic \
  --mesh-qfactor 1.0 \
  --output-dir /srv/jet-legends/geodata/terrain \
  copernicus-wgs84-filled.tif
```

`layer.json` is mandatory. The fork writes gzipped `.terrain` payloads, so the server must attach
`Content-Encoding: gzip` rather than compressing them a second time. A ready Nginx fragment is at
[`deploy/nginx/cesium-geodata.conf`](../deploy/nginx/cesium-geodata.conf).

GLO-30 is about 30 m posting at the equator. A terrain URL level of 14 does not create new surveyed
detail beyond that source resolution; the procedural material may add sub-pixel visual detail, but
collision and mountain geometry must remain faithful to the DEM.

## 3. Viewer configuration

Copy `.env.example` to `.env.local` and point it at the static data host:

```dotenv
VITE_CESIUM_IMAGERY_URL=https://geo.example.com/geodata/imagery/{z}/{x}/{y}.jpg
VITE_CESIUM_TERRAIN_URL=https://geo.example.com/geodata/terrain/
VITE_CESIUM_IMAGERY_CREDIT="Contains modified Copernicus Sentinel data 2024"
VITE_CESIUM_TERRAIN_CREDIT="Copernicus DEM GLO-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018; provided under COPERNICUS by the European Union and ESA; all rights reserved."
VITE_CESIUM_IMAGERY_MAX_LEVEL=14
VITE_CESIUM_TILE_CACHE_SIZE=320
VITE_CESIUM_MAXIMUM_SSE=3.0
VITE_CESIUM_MIN_RESOLUTION_SCALE=0.68
VITE_CESIUM_MAX_RESOLUTION_SCALE=1.0
VITE_CESIUM_MSAA_SAMPLES=2
VITE_CESIUM_PROCEDURAL_TRANSITION_START_M=12000
VITE_CESIUM_PROCEDURAL_TRANSITION_END_M=26000
VITE_SEMANTIC_WORLD=true
VITE_SEMANTIC_WORLD_MANIFEST_URL=/data/semantic/manifest.json
```

Frame-rate target is a persisted player setting, not a build-time Cesium environment variable.

## Hybrid surface hand-off

Cesium remains live at every altitude and owns the sole visible global DEM,
aerial imagery, atmosphere and 3D Tiles. Procedural snow, glacier, cliff, rock,
alpine and coastline classification is evaluated by a custom Cesium globe
material using Cesium World Terrain's own height and slope inputs. There is no
second Three.js terrain surface to cover buildings or create false mountain
walls. The procedural contribution fades out with a
smootherstep curve between the two configured heights; by the end of the band,
Cesium imagery is the complete visible surface.

Active catalogue runways are built directly from the published threshold
coordinates, clamped to Cesium terrain and stored in Earth-fixed coordinates.
The hidden Three airport remains only for runway collision/ground handling, so
pavement cannot follow the aircraft or float over Cesium buildings. The catalogue layer
streams up to 32 airports within 120 km of the aircraft and refreshes after
20 km of travel, providing global coverage without allocating every airport on
Earth at once.

Change the Sentinel year and DEM notice to match the exact source products. A third-party
"cloudless" mosaic does not automatically inherit the raw Sentinel licence; either build the
composite from Sentinel products yourself or verify the mosaic supplier's commercial terms.

Create the globe and pass the canonical aircraft state to the visual governor:

```ts
import { createCesiumFlightViewer } from "./cesium";

const runtime = await createCesiumFlightViewer("world-canvas");

// Each simulation tick; this changes rendering quality only.
runtime.performance.updateFlightState({
  altitudeMeters: aircraft.altitudeMSL,
  speedMetersPerSecond: aircraft.trueAirspeed
});

// On route/view teardown:
runtime.destroy();
```

The baseline in [`src/cesium/CesiumFlightViewer.ts`](../src/cesium/CesiumFlightViewer.ts) makes these
flight-specific choices:

- continuous rendering and a 60 Hz target for responsive flight controls;
- WebGL 2 with a high-performance GPU preference;
- `scene3DOnly`, opaque rendering, no UI widgets, no picking for buildings, and no shadow-map pass;
- a 320-tile globe working set, ancestor preloading on, sibling preloading off, and a descendant
  loading limit so an unresolved child cannot make the horizon disappear;
- terrain SSE that grows smoothly with camera speed, altitude, and measured frame pressure;
- resolution scale that eases down under sustained pressure rather than flashing between modes;
- lighting, atmospheric scattering, fog, terrain skirts, and depth testing against terrain.

`tileCacheSize` is a tile-count working-set target, not a strict byte allocator. Browser and GPU
texture memory also vary by imagery format and visible tile mix. Treat 320 as the initial desktop
profile and profile `performance.memory`, GPU process memory, tile queue depth, and frame time on the
target hardware.

## 4. GPU building chunks

The building API takes real, already-resolved footprint metrics in the chunk's local East-North-Up
frame:

```ts
import { BuildingChunkManager } from "./cesium";

const buildings = new BuildingChunkManager(runtime.viewer);

await buildings.loadChunk({
  id: "jfk-urban-40.65--73.78",
  longitudeDegrees: -73.78,
  latitudeDegrees: 40.65,
  originHeightMeters: 2,
  maximumDrawDistanceMeters: 60_000,
  buildings: footprintRows.map((row) => ({
    eastMeters: row.centroidEast,
    northMeters: row.centroidNorth,
    baseHeightMeters: row.sampledTerrainHeight - chunkOriginHeight,
    widthMeters: row.orientedWidth,
    depthMeters: row.orientedDepth,
    heightMeters: row.measuredHeight ?? row.levels * 3.1,
    headingRadians: row.counterClockwiseHeadingFromEast
  }))
});

buildings.setNightFactor(0.85);
```

The implementation deliberately does not create a Cesium entity or JavaScript object per rendered
building:

1. A Web Worker packs up to 8,192 footprint instances into one GLB.
2. The GLB contains one 24-vertex cuboid and `EXT_mesh_gpu_instancing` translation, rotation, and
   scale buffers.
3. `EXT_instance_features` supplies a stable implicit building ID for variation.
4. One Cesium `Model` anchors the whole chunk using `eastNorthUpToFixedFrame`.
5. One `CustomShader` draws meter-scaled window grids, façade palettes, glass response, roof
   darkening, occupancy, and night emissive light entirely with GLSL math and no window textures.
6. Chunk LRU eviction limits the number of live models. Geometry calculation never runs in the
   flight/render loop.

Recommended production budgets:

| Resource | Initial desktop budget |
| --- | ---: |
| Chunk edge | 1–2 km |
| Instances per chunk | 1,000–8,192 |
| Visible/retained chunks | 64 / 96 |
| Geometry workers | 2 |
| GLB uploads | At most 1 per frame |
| Building draw distance | 20–60 km by density |
| Terrain SSE | 3 nominal, up to 10 under pressure |
| Resolution scale | 0.68–1.0 |

For non-rectangular landmarks, retain a second low-frequency path for authored meshes or footprint
triangulation. Ordinary city fabric remains instanced; hero buildings must never turn the global
dataset back into millions of draw calls.

## 5. Streaming policy that does not flash

Keep a coarse parent tile on screen until all selected children are render-ready. Never hide the
procedural/parent surface merely because a higher-detail request started. New chunks enter in the
following order:

1. keep ancestor terrain and low-resolution imagery visible;
2. request the next DEM and image level in the predicted flight corridor;
3. upload at a bounded rate;
4. crossfade only after the replacement has decoded and reached the GPU;
5. retire the parent after coverage is complete.

Prediction should use aircraft velocity and turn rate, not camera look direction alone. A practical
look-ahead is 8–15 seconds plus a 360-degree coarse ring, which preserves the full horizon during a
fast turn.

## 6. Validation gates

- Fly a repeatable JFK, Dubai, Mumbai, Lukla, and Himalaya route at 500 ft, 5,000 ft, 20,000 ft, and
  40,000 ft MSL.
- Record p50/p95/p99 frame time, not only average FPS. The 60 FPS p95 budget is 16.7 ms.
- Assert no simulation coordinate changes when terrain LOD, imagery LOD, or building chunks swap.
- Assert that unloaded/reloaded chunks generate byte-identical instance data.
- Validate random samples against DEM heights and source building footprints.
- Test network shaping, missing tiles, and corrupt tiles while maintaining ancestor coverage.

The existing Three.js renderer remains available during migration. Introduce Cesium behind a
renderer feature flag, connect the aircraft's canonical WGS84 state, then move terrain, imagery,
airports, water, and settlements one subsystem at a time. Do not run two full globe renderers in the
same production frame.
