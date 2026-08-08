#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <copernicus-dem.tif|input-directory> <output-directory>" >&2
  exit 64
fi

input_path=$1
output_dir=$2
max_zoom=${MAX_ZOOM:-14}
threads=${THREADS:-8}
gdal_cache_mb=${GDAL_CACHEMAX_MB:-6144}
warp_memory_bytes=${WARP_MEMORY_BYTES:-4294967296}
mesh_quality_factor=${MESH_QUALITY_FACTOR:-1.0}
nodata_value=${NODATA_VALUE:--9999}

for tool in gdalbuildvrt gdalwarp gdal_fillnodata.py gdaladdo ctb-tile; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "Missing required command: $tool" >&2
    exit 69
  }
done

# The main geo-data CTB branch produces heightmap terrain. Quantized mesh is
# provided by the ahuarte47/master-quantized-mesh fork, whose help exposes Mesh,
# --cesium-friendly and --vertex-normals.
ctb_help=$(ctb-tile --help 2>&1 || true)
if ! grep -q "Mesh" <<<"$ctb_help" || ! grep -q "cesium-friendly" <<<"$ctb_help"; then
  echo "This ctb-tile build has no quantized-mesh support." >&2
  echo "Build https://github.com/ahuarte47/cesium-terrain-builder/tree/master-quantized-mesh" >&2
  exit 69
fi

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/jet-legends-dem.XXXXXX")
trap 'rm -rf "$work_dir"' EXIT

source_vrt="$work_dir/copernicus-source.vrt"
wgs84_tif="$work_dir/copernicus-wgs84.tif"
filled_tif="$work_dir/copernicus-wgs84-filled.tif"

if [[ -d "$input_path" ]]; then
  mapfile -t source_files < <(find "$input_path" -type f \( -name '*.tif' -o -name '*.tiff' \) -print | sort)
  if [[ ${#source_files[@]} -eq 0 ]]; then
    echo "No DEM GeoTIFF files found under $input_path" >&2
    exit 66
  fi
  gdalbuildvrt -resolution highest -r cubic -srcnodata "$nodata_value" -vrtnodata "$nodata_value" "$source_vrt" "${source_files[@]}"
else
  gdalbuildvrt -resolution highest -r cubic -srcnodata "$nodata_value" -vrtnodata "$nodata_value" "$source_vrt" "$input_path"
fi

# Quantized-mesh CTB uses the global-geodetic profile. Pre-warp once to WGS84,
# tile the source GeoTIFF, and build overviews so CTB does not repeatedly warp a
# global GLO-30 mosaic at every level.
GDAL_CACHEMAX="$gdal_cache_mb" gdalwarp \
  -t_srs EPSG:4326 \
  -r cubic \
  -ot Float32 \
  -srcnodata "$nodata_value" \
  -dstnodata "$nodata_value" \
  -multi \
  -wo NUM_THREADS=ALL_CPUS \
  -wm "$warp_memory_bytes" \
  -co TILED=YES \
  -co BLOCKXSIZE=512 \
  -co BLOCKYSIZE=512 \
  -co COMPRESS=DEFLATE \
  -co PREDICTOR=3 \
  -co BIGTIFF=YES \
  "$source_vrt" "$wgs84_tif"

# CTB does not safely interpolate NODATA. Fill holes before meshing; ocean and
# outside-coverage policy should be handled in the source mosaic itself.
gdal_fillnodata.py -md 100 -si 2 "$wgs84_tif" "$filled_tif"
gdaladdo -r average --config COMPRESS_OVERVIEW DEFLATE "$filled_tif" 2 4 8 16 32 64 128

mkdir -p "$output_dir"
GDAL_CACHEMAX="$gdal_cache_mb" ctb-tile \
  -f Mesh \
  -C \
  -N \
  -p geodetic \
  -c "$threads" \
  -s "$max_zoom" \
  -e 0 \
  -r cubic \
  -g "$mesh_quality_factor" \
  -m "$warp_memory_bytes" \
  -o "$output_dir" \
  "$filled_tif"

if [[ ! -f "$output_dir/layer.json" ]]; then
  echo "ctb-tile completed without layer.json; the terrain endpoint is incomplete." >&2
  exit 70
fi

echo "Copernicus quantized-mesh terrain ready: $output_dir"
