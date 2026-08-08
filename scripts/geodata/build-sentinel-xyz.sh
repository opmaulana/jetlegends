#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <sentinel-mosaic.tif|input-directory> <output-directory>" >&2
  exit 64
fi

input_path=$1
output_dir=$2
min_zoom=${MIN_ZOOM:-0}
max_zoom=${MAX_ZOOM:-14}
processes=${PROCESSES:-8}
jpeg_quality=${JPEG_QUALITY:-88}
gdal_cache_mb=${GDAL_CACHEMAX_MB:-4096}
stretch_min=${STRETCH_MIN:-}
stretch_max=${STRETCH_MAX:-}

for tool in gdalbuildvrt gdalwarp gdal_translate gdaladdo gdal2tiles.py; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "Missing required command: $tool" >&2
    exit 69
  }
done

if ! gdal2tiles.py --help 2>&1 | grep -q -- "--tiledriver"; then
  echo "GDAL 3.9+ is required for direct JPEG output from gdal2tiles.py." >&2
  exit 69
fi

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/jet-legends-sentinel.XXXXXX")
trap 'rm -rf "$work_dir"' EXIT

source_vrt="$work_dir/sentinel-source.vrt"
mercator_tif="$work_dir/sentinel-web-mercator.tif"
byte_tif="$work_dir/sentinel-byte-rgb.tif"

if [[ -d "$input_path" ]]; then
  mapfile -t source_files < <(find "$input_path" -type f \( -name '*.tif' -o -name '*.tiff' \) -print | sort)
  if [[ ${#source_files[@]} -eq 0 ]]; then
    echo "No GeoTIFF files found under $input_path" >&2
    exit 66
  fi
  gdalbuildvrt -resolution highest -r bilinear "$source_vrt" "${source_files[@]}"
else
  gdalbuildvrt -resolution highest -r bilinear "$source_vrt" "$input_path"
fi

# Cesium's WebMercatorTilingScheme and gdal2tiles --xyz both use north-origin
# XYZ addressing. The 85.05112878 clamp is the valid Web Mercator latitude.
GDAL_CACHEMAX="$gdal_cache_mb" gdalwarp \
  -t_srs EPSG:3857 \
  -te_srs EPSG:4326 \
  -te -180 -85.05112878 180 85.05112878 \
  -r lanczos \
  -multi \
  -wo NUM_THREADS=ALL_CPUS \
  -co TILED=YES \
  -co BLOCKXSIZE=512 \
  -co BLOCKYSIZE=512 \
  -co COMPRESS=DEFLATE \
  -co BIGTIFF=YES \
  "$source_vrt" "$mercator_tif"

scale_args=()
if [[ -n "$stretch_min" && -n "$stretch_max" ]]; then
  scale_args=(-scale "$stretch_min" "$stretch_max" 0 255)
fi

# gdal2tiles clamps non-Byte input. Make the conversion explicit so Sentinel
# reflectance mosaics can opt into a controlled STRETCH_MIN/STRETCH_MAX.
gdal_translate \
  -of GTiff \
  -ot Byte \
  -b 1 -b 2 -b 3 \
  "${scale_args[@]}" \
  -co TILED=YES \
  -co BLOCKXSIZE=512 \
  -co BLOCKYSIZE=512 \
  -co COMPRESS=DEFLATE \
  -co BIGTIFF=YES \
  "$mercator_tif" "$byte_tif"

gdaladdo -r average --config COMPRESS_OVERVIEW DEFLATE "$byte_tif" 2 4 8 16 32 64
mkdir -p "$output_dir"

GDAL_CACHEMAX="$gdal_cache_mb" gdal2tiles.py \
  --xyz \
  --profile=mercator \
  --resampling=lanczos \
  --zoom="${min_zoom}-${max_zoom}" \
  --tilesize=256 \
  --tiledriver=JPEG \
  --jpeg-quality="$jpeg_quality" \
  --processes="$processes" \
  --webviewer=none \
  --resume \
  "$byte_tif" "$output_dir"

echo "Sentinel XYZ tiles ready: $output_dir/{z}/{x}/{y}.jpg"
