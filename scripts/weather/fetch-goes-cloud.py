#!/usr/bin/env python3
"""Fetch and normalize one timestamp-aligned NOAA GOES-19 ABI L2 cloud field.

Raw Full Disk NetCDF stays outside the browser and Git. The output is a small,
regular geographic grid consumed by CloudObservationField. NOAA's public AWS
bucket is unsigned; no account credentials are required.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
from netCDF4 import Dataset


PRODUCTS = {
    "mask": "ABI-L2-ACMF",
    "height": "ABI-L2-ACHA2KMF",
    "temperature": "ABI-L2-ACHTF",
    "phase": "ABI-L2-ACTPF",
    "opticalDepth": "ABI-L2-COD2KMF",
    "pressure": "ABI-L2-CTPF",
}
VARIABLES = {
    "mask": "BCM",
    "height": "HT",
    "temperature": "TEMP",
    "phase": "Phase",
    "opticalDepth": "COD",
    "pressure": "PRES",
}
SCAN_PATTERN = re.compile(r"_s(\d{13,15})_")


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-dir", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--bbox", default="-130,15,-55,60")
    parser.add_argument("--step", type=float, default=0.5)
    parser.add_argument("--work-dir", type=Path)
    parser.add_argument("--scan-time", help="UTC ISO time used to find the containing hourly prefix")
    parser.add_argument(
        "--satellite",
        default="goes19",
        choices=("goes18", "goes19"),
        help="Official NOAA public bucket/platform to normalize.",
    )
    return parser.parse_args()


def run(*command: str) -> str:
    return subprocess.run(command, check=True, text=True, capture_output=True).stdout


def list_prefix(satellite: str, product: str, time: datetime) -> list[str]:
    prefix = f"s3://noaa-{satellite}/{product}/{time.year}/{time.timetuple().tm_yday:03d}/{time.hour:02d}/"
    listing = run("aws", "s3", "ls", "--region", "us-east-1", "--no-sign-request", prefix)
    return [line.split()[-1] for line in listing.splitlines() if line.strip().endswith(".nc")]


def fetch_aligned(target: Path, requested: datetime | None, satellite: str) -> dict[str, Path]:
    target.mkdir(parents=True, exist_ok=True)
    anchor = requested or datetime.now(timezone.utc) - timedelta(minutes=12)
    selected_names = None
    scan_hour = None
    selected_scan = None
    for hours_back in range(4):
        candidate_hour = anchor - timedelta(hours=hours_back)
        listings = {
            kind: list_prefix(satellite, product, candidate_hour)
            for kind, product in PRODUCTS.items()
        }
        # NOAA publishes companion products independently. The newest mask can
        # briefly lead height/phase/optical files, so select the newest scan
        # that is complete across every requested product.
        for mask_name in reversed(listings["mask"]):
            match = SCAN_PATTERN.search(mask_name)
            if not match:
                continue
            scan = match.group(1)
            aligned = {
                kind: next((entry for entry in names if f"_s{scan}_" in entry), None)
                for kind, names in listings.items()
            }
            if all(aligned.values()):
                selected_names = aligned
                selected_scan = scan
                scan_hour = candidate_hour
                break
        if selected_names:
            break
    if not selected_names or not selected_scan or not scan_hour:
        raise RuntimeError(
            f"No recent complete timestamp-aligned {satellite.upper()} Full Disk scan was found."
        )

    files: dict[str, Path] = {}
    for kind, product in PRODUCTS.items():
        name = selected_names[kind]
        assert name is not None
        remote = (
            f"s3://noaa-{satellite}/{product}/{scan_hour.year}/"
            f"{scan_hour.timetuple().tm_yday:03d}/{scan_hour.hour:02d}/{name}"
        )
        local = target / name
        if not local.exists():
            subprocess.run(
                ["aws", "s3", "cp", "--region", "us-east-1", "--no-sign-request", remote, str(local)],
                check=True,
            )
        files[kind] = local
    return files


def discover(source: Path) -> dict[str, Path]:
    files = list(source.glob("*.nc"))
    by_scan: dict[str, dict[str, Path]] = {}
    for kind, product in PRODUCTS.items():
        matches = sorted(path for path in files if f"_{product}-" in path.name)
        if not matches:
            raise RuntimeError(f"Missing {product} below {source}.")
        for path in matches:
            match = SCAN_PATTERN.search(path.name)
            if match:
                by_scan.setdefault(match.group(1), {})[kind] = path
    complete_scans = sorted(
        scan for scan, products in by_scan.items() if len(products) == len(PRODUCTS)
    )
    if not complete_scans:
        raise RuntimeError(f"No complete aligned GOES scan exists below {source}.")
    return by_scan[complete_scans[-1]]


def target_grid(bbox: tuple[float, float, float, float], step: float) -> tuple[np.ndarray, np.ndarray]:
    west, south, east, north = bbox
    longitudes = np.arange(west, east + step * 0.25, step)
    latitudes = np.arange(south, north + step * 0.25, step)
    lon_grid, lat_grid = np.meshgrid(longitudes, latitudes)
    return lat_grid.ravel(), lon_grid.ravel()


def scan_angles(dataset: Dataset, latitudes: np.ndarray, longitudes: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    projection = dataset.variables["goes_imager_projection"]
    req = float(projection.semi_major_axis)
    rpol = float(projection.semi_minor_axis)
    height = float(projection.perspective_point_height) + req
    origin = math.radians(float(projection.longitude_of_projection_origin))
    latitude = np.radians(latitudes)
    longitude = np.radians(longitudes)
    geocentric = np.arctan((rpol * rpol) / (req * req) * np.tan(latitude))
    eccentricity = (req * req - rpol * rpol) / (req * req)
    radius = rpol / np.sqrt(1 - eccentricity * np.cos(geocentric) ** 2)
    delta = longitude - origin
    sx = height - radius * np.cos(geocentric) * np.cos(delta)
    sy = -radius * np.cos(geocentric) * np.sin(delta)
    sz = radius * np.sin(geocentric)
    distance = np.sqrt(sx * sx + sy * sy + sz * sz)
    visible = height * (height - sx) >= sy * sy + (req * req / (rpol * rpol)) * sz * sz
    return np.arcsin(-sy / distance), np.arctan2(sz, sx), visible


def indices(dataset: Dataset, latitudes: np.ndarray, longitudes: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    x_angle, y_angle, visible = scan_angles(dataset, latitudes, longitudes)
    x = np.asarray(dataset.variables["x"][:])
    y = np.asarray(dataset.variables["y"][:])
    columns = nearest_indices(x, x_angle)
    rows = nearest_indices(y, y_angle)
    return rows, columns, visible


def nearest_indices(axis: np.ndarray, targets: np.ndarray) -> np.ndarray:
    descending = axis[0] > axis[-1]
    ordered = axis[::-1] if descending else axis
    upper = np.searchsorted(ordered, targets, side="left")
    upper = np.clip(upper, 1, len(ordered) - 1)
    lower = upper - 1
    selected = np.where(
        np.abs(targets - ordered[lower]) <= np.abs(ordered[upper] - targets), lower, upper
    )
    return len(axis) - 1 - selected if descending else selected


def windows(dataset: Dataset, variable: str, rows: np.ndarray, columns: np.ndarray, radius: int = 2) -> np.ndarray:
    values = dataset.variables[variable]
    offsets = np.arange(-radius, radius + 1)
    row_index = np.clip(rows[:, None, None] + offsets[None, :, None], 0, values.shape[0] - 1)
    col_index = np.clip(columns[:, None, None] + offsets[None, None, :], 0, values.shape[1] - 1)
    # Orthogonal indexing in netCDF4 is not paired like NumPy. Load once, then
    # gather the small windows vectorially; peak memory remains bounded to one product.
    full = values[:]
    if np.ma.isMaskedArray(full):
        # Several categorical products are unsigned integers. Cast before
        # filling so their masked pixels can carry NaN like the float fields.
        full = full.astype(np.float32).filled(np.nan)
    return np.asarray(full)[row_index, col_index]


def finite_percentile(values: np.ndarray, percentile: float) -> np.ndarray:
    result = np.full(values.shape[0], np.nan, dtype=float)
    finite_rows = np.any(np.isfinite(values), axis=(1, 2))
    if np.any(finite_rows):
        with np.errstate(all="ignore"):
            result[finite_rows] = np.nanpercentile(
                values[finite_rows], percentile, axis=(1, 2)
            )
    return result


def phase_name(samples: np.ndarray) -> list[str | None]:
    labels = {1: "liquid", 2: "supercooled-liquid", 3: "mixed", 4: "ice"}
    result: list[str | None] = []
    for sample in samples:
        valid = sample[np.isfinite(sample) & np.isin(sample, [1, 2, 3, 4])].astype(int)
        if not len(valid):
            result.append(None)
            continue
        counts = np.bincount(valid, minlength=5)
        result.append(labels[int(np.argmax(counts[1:5]) + 1)])
    return result


def rounded(value: float, digits: int = 3) -> float | None:
    return round(float(value), digits) if math.isfinite(float(value)) else None


def normalize(
    files: dict[str, Path],
    bbox: tuple[float, float, float, float],
    step: float,
    satellite: str = "goes19",
) -> dict:
    latitudes, longitudes = target_grid(bbox, step)
    metadata = {}
    samples = {}
    quality = []
    visible = np.ones(len(latitudes), dtype=bool)
    for kind, path in files.items():
        with Dataset(path) as dataset:
            observed = str(dataset.time_coverage_start)
            metadata[kind] = {
                "product": PRODUCTS[kind],
                "file": path.name,
                "title": str(dataset.title),
                "observedAt": observed,
            }
            rows, columns, product_visible = indices(dataset, latitudes, longitudes)
            visible &= product_visible
            samples[kind] = windows(dataset, VARIABLES[kind], rows, columns)
            if "DQF" in dataset.variables:
                dqf = windows(dataset, "DQF", rows, columns)
                quality.append(np.mean(dqf == 0, axis=(1, 2)))

    observed_times = {entry["observedAt"] for entry in metadata.values()}
    if len(observed_times) != 1:
        raise RuntimeError(f"Product observation times differ: {sorted(observed_times)}")
    observed_at = observed_times.pop()
    cloudy = samples["mask"] >= 0.5
    height = np.where(cloudy, samples["height"], np.nan)
    low = np.mean(cloudy & (height < 3_000), axis=(1, 2))
    mid = np.mean(cloudy & (height >= 3_000) & (height < 7_000), axis=(1, 2))
    high = np.mean(cloudy & (height >= 7_000), axis=(1, 2))
    top = finite_percentile(height, 80)
    temperature = finite_percentile(np.where(cloudy, samples["temperature"], np.nan), 50)
    pressure = finite_percentile(np.where(cloudy, samples["pressure"], np.nan), 50)
    optical = finite_percentile(np.where(cloudy, samples["opticalDepth"], np.nan), 50)
    phases = phase_name(np.where(cloudy, samples["phase"], np.nan))
    confidence = np.mean(np.stack(quality), axis=0) if quality else np.full(len(latitudes), 0.7)

    cells = []
    for index in np.flatnonzero(visible):
        cell = {
            "latitude": rounded(latitudes[index], 4),
            "longitude": rounded(longitudes[index], 4),
            "observedAt": observed_at,
            "lowCoverage": rounded(low[index]),
            "midCoverage": rounded(mid[index]),
            "highCoverage": rounded(high[index]),
            "confidence": rounded(min(0.95, 0.55 + confidence[index] * 0.4)),
            "source": f"noaa-{satellite}-abi-l2",
            "provider": "NOAA",
            "satellite": satellite.upper().replace("GOES", "GOES-"),
            "observedFields": [
                "cloud-mask",
                "cloud-top-height",
                "cloud-top-temperature",
                "cloud-top-pressure",
                "cloud-phase",
                "cloud-optical-depth",
            ],
            "product": "ABI-L2 physical cloud composite",
            "horizontalResolutionMeters": 2_000,
        }
        optional = {
            "cloudTopHeightMetersMSL": rounded(top[index], 1),
            "cloudTopTemperatureKelvin": rounded(temperature[index], 2),
            "cloudTopPressureHectopascals": rounded(pressure[index], 2),
            "opticalThickness": rounded(optical[index], 3),
            "phase": phases[index],
        }
        cell.update({key: value for key, value in optional.items() if value is not None})
        cells.append(cell)
    return {
        "schemaVersion": 1,
        "provider": f"NOAA {satellite.upper().replace('GOES', 'GOES-')} ABI",
        "source": f"s3://noaa-{satellite}",
        "observedAt": observed_at,
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "coverage": list(bbox),
        "gridStepDegrees": step,
        "products": metadata,
        "cells": cells,
    }


def write_json_atomic(path: Path, document: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(document, separators=(",", ":")) + "\n"
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False
    ) as handle:
        temporary = Path(handle.name)
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def main() -> None:
    args = arguments()
    bbox = tuple(float(value) for value in args.bbox.split(","))
    if len(bbox) != 4 or args.step <= 0:
        raise ValueError("--bbox must be west,south,east,north and --step must be positive.")
    if args.source_dir:
        files = discover(args.source_dir)
        temporary = None
    else:
        temporary = None if args.work_dir else tempfile.TemporaryDirectory(prefix="jl-goes19-")
        work = args.work_dir or Path(temporary.name)
        requested = datetime.fromisoformat(args.scan_time.replace("Z", "+00:00")) if args.scan_time else None
        files = fetch_aligned(work, requested, args.satellite)
    document = normalize(files, bbox, args.step, args.satellite)
    write_json_atomic(args.output, document)
    print(json.dumps({
        "output": str(args.output),
        "observedAt": document["observedAt"],
        "cells": len(document["cells"]),
        "products": list(document["products"]),
    }))
    if temporary:
        temporary.cleanup()


if __name__ == "__main__":
    main()
