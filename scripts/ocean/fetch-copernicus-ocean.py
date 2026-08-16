#!/usr/bin/env python3
"""Build a bounded browser cache from Copernicus Marine subset products.

Raw NetCDF and credentials stay server-side. The emitted schema-v2 JSON uses
compact row-major arrays and keeps independent colour, wave and current valid
times. Use --source-dir for already-downloaded subsets, or let the official
Copernicus Marine Toolbox discover credentials from its supported stores.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import xarray as xr


DATASETS = {
    "currents": "cmems_mod_glo_phy-cur_anfc_0.083deg_PT6H-i",
    "waves": "cmems_mod_glo_wav_anfc_0.083deg_PT3H-i",
    "colour": "cmems_obs-oc_glo_bgc-reflectance_nrt_l3-multi-4km_P1D",
}
VARIABLES = {
    "currents": ["uo", "vo"],
    "waves": ["VHM0", "VTM10", "VMDR"],
    # The current global daily multisensor product samples green/red at
    # 555/670 nm. Runtime field names remain representative 560/665 bands.
    "colour": ["RRS443", "RRS555", "RRS670"],
}
LOOKBACK_DAYS = {"currents": 1, "waves": 1, "colour": 4}
FIELD_VARIABLES = {
    "rrs443": ("RRS443", "rrs443"),
    "rrs560": ("RRS555", "RRS560", "rrs555", "rrs560"),
    "rrs665": ("RRS670", "RRS665", "rrs670", "rrs665"),
    "significantWaveHeightMeters": ("VHM0", "swh"),
    "meanPeriodSeconds": ("VTM10", "mwp"),
    "meanDirectionDegrees": ("VMDR", "mwd"),
    "currentEastMetersPerSecond": ("uo",),
    "currentNorthMetersPerSecond": ("vo",),
}


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--metrics-output", type=Path)
    parser.add_argument("--source-dir", type=Path)
    parser.add_argument("--raw-dir", type=Path)
    parser.add_argument("--bbox", default="-75,34,-60,45")
    parser.add_argument("--step", type=float, default=0.25)
    parser.add_argument("--time", help="UTC ISO upper bound; defaults to current UTC")
    parser.add_argument("--currents-dataset", default=DATASETS["currents"])
    parser.add_argument("--waves-dataset", default=DATASETS["waves"])
    parser.add_argument("--colour-dataset", default=DATASETS["colour"])
    return parser.parse_args()


def parse_bbox(value: str) -> tuple[float, float, float, float]:
    values = tuple(float(item) for item in value.split(","))
    if len(values) != 4:
        raise ValueError("--bbox must be west,south,east,north.")
    bbox = (values[0], values[1], values[2], values[3])
    if not (bbox[0] < bbox[2] and bbox[1] < bbox[3]):
        raise ValueError("--bbox must have increasing bounds.")
    return bbox


def parse_time(value: str | None) -> datetime:
    when = (
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        if value
        else datetime.now(timezone.utc)
    )
    return when.replace(tzinfo=timezone.utc) if when.tzinfo is None else when


def toolbox_executable() -> str:
    adjacent = Path(sys.executable).with_name("copernicusmarine")
    if adjacent.exists():
        return str(adjacent)
    executable = shutil.which("copernicusmarine")
    if executable:
        return executable
    raise RuntimeError(
        "Copernicus Marine Toolbox is not installed in the active Python environment. "
        "Create an isolated environment and install scripts/ocean/requirements.txt."
    )


def requested_range(kind: str, when: datetime) -> tuple[datetime, datetime]:
    return when - timedelta(days=LOOKBACK_DAYS[kind]), when


def subset_command(
    kind: str,
    dataset: str,
    target: Path,
    bbox: tuple[float, float, float, float],
    when: datetime,
) -> list[str]:
    west, south, east, north = bbox
    start, end = requested_range(kind, when)
    command = [
        toolbox_executable(),
        "subset",
        "--dataset-id",
        dataset,
        "--minimum-longitude",
        str(west),
        "--maximum-longitude",
        str(east),
        "--minimum-latitude",
        str(south),
        "--maximum-latitude",
        str(north),
        "--start-datetime",
        start.isoformat(),
        "--end-datetime",
        end.isoformat(),
        "--output-directory",
        str(target),
        "--output-filename",
        f"{kind}.nc",
        "--overwrite",
        "--disable-progress-bar",
    ]
    if kind == "currents":
        command.extend(["--minimum-depth", "0", "--maximum-depth", "1"])
    for name in VARIABLES[kind]:
        command.extend(["--variable", name])
    return command


def fetch(
    kind: str,
    dataset: str,
    target: Path,
    bbox: tuple[float, float, float, float],
    when: datetime,
) -> tuple[Path, float]:
    # Do not preflight environment variables or read credential files here.
    # The official Toolbox owns credential discovery (environment, config,
    # keyring/prompt) and returns an actionable authentication error itself.
    started = time.perf_counter()
    subprocess.run(subset_command(kind, dataset, target, bbox, when), check=True)
    return target / f"{kind}.nc", time.perf_counter() - started


def source_files(source: Path) -> dict[str, Path]:
    files = {kind: source / f"{kind}.nc" for kind in DATASETS}
    missing = [str(path) for path in files.values() if not path.exists()]
    if missing:
        raise RuntimeError(f"Missing offline Copernicus subsets: {', '.join(missing)}")
    return files


def coordinate(dataset: xr.Dataset | xr.DataArray, names: tuple[str, ...]) -> str:
    for name in names:
        if name in dataset.coords:
            return name
    raise RuntimeError(f"Dataset lacks coordinate aliases {names}.")


def required_variable(dataset: xr.Dataset, aliases: tuple[str, ...]) -> xr.DataArray:
    lookup = {name.lower(): name for name in dataset.data_vars}
    for alias in aliases:
        if alias.lower() in lookup:
            return dataset[lookup[alias.lower()]]
    raise RuntimeError(
        f"Dataset lacks required variable aliases {aliases}; available={tuple(dataset.data_vars)}"
    )


def latest_surface(dataset: xr.Dataset, aliases: tuple[str, ...]) -> xr.DataArray:
    value = required_variable(dataset, aliases)
    latitude_name = coordinate(value, ("latitude", "lat"))
    longitude_name = coordinate(value, ("longitude", "lon"))
    for dimension in tuple(value.dims):
        if dimension in (latitude_name, longitude_name):
            continue
        lowered = dimension.lower()
        if lowered in ("time", "valid_time"):
            value = value.isel({dimension: -1})
        elif lowered in ("depth", "depthu", "depthv"):
            depths = np.asarray(value[dimension].values, dtype=float)
            value = value.isel({dimension: int(np.nanargmin(np.abs(depths)))})
        else:
            value = value.isel({dimension: 0})
    return value.transpose(latitude_name, longitude_name)


def latest_valid_time(dataset: xr.Dataset, fallback: datetime) -> str:
    for name in ("time", "valid_time"):
        if name in dataset.coords and dataset[name].size:
            raw = np.asarray(dataset[name].values).reshape(-1)[-1]
            rendered = np.datetime_as_string(raw, unit="s", timezone="UTC")
            return rendered if rendered.endswith("Z") else f"{rendered}Z"
    return fallback.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def axis_step(dataset: xr.Dataset, names: tuple[str, ...]) -> float:
    name = coordinate(dataset, names)
    values = np.asarray(dataset[name].values, dtype=float).reshape(-1)
    if values.size < 2:
        return 0.0
    return float(np.nanmedian(np.abs(np.diff(values))))


def grid_axis(start: float, end: float, step: float) -> np.ndarray:
    count = int(math.floor((end - start) / step + 1e-8)) + 1
    return start + np.arange(count, dtype=float) * step


def sample_grid(
    dataset: xr.Dataset,
    aliases: tuple[str, ...],
    latitudes: np.ndarray,
    longitudes: np.ndarray,
) -> list[float | None]:
    value = latest_surface(dataset, aliases)
    latitude_name = coordinate(value, ("latitude", "lat"))
    longitude_name = coordinate(value, ("longitude", "lon"))
    sampled = value.sel(
        {
            latitude_name: xr.DataArray(latitudes, dims=("target_latitude",)),
            longitude_name: xr.DataArray(longitudes, dims=("target_longitude",)),
        },
        method="nearest",
    ).transpose("target_latitude", "target_longitude")
    values = np.asarray(sampled.values, dtype=float).reshape(-1)
    return [float(item) if math.isfinite(float(item)) else None for item in values]


def missing_fraction(*fields: list[float | None]) -> float:
    if not fields or not fields[0]:
        return 1.0
    missing = sum(any(field[index] is None for field in fields) for index in range(len(fields[0])))
    return missing / len(fields[0])


def normalize(
    files: dict[str, Path],
    bbox: tuple[float, float, float, float],
    step: float,
    when: datetime,
    dataset_ids: dict[str, str],
    fetch_seconds: dict[str, float],
) -> dict[str, Any]:
    datasets = {kind: xr.open_dataset(path) for kind, path in files.items()}
    try:
        west, south, east, north = bbox
        latitudes = grid_axis(south, north, step)
        longitudes = grid_axis(west, east, step)
        times = {kind: latest_valid_time(dataset, when) for kind, dataset in datasets.items()}
        fields: dict[str, list[float | None]] = {}
        normalization_seconds: dict[str, float] = {}
        for kind, names in (
            ("colour", ("rrs443", "rrs560", "rrs665")),
            (
                "waves",
                ("significantWaveHeightMeters", "meanPeriodSeconds", "meanDirectionDegrees"),
            ),
            ("currents", ("currentEastMetersPerSecond", "currentNorthMetersPerSecond")),
        ):
            started = time.perf_counter()
            for name in names:
                fields[name] = sample_grid(
                    datasets[kind], FIELD_VARIABLES[name], latitudes, longitudes
                )
            normalization_seconds[kind] = time.perf_counter() - started

        colour_missing = missing_fraction(fields["rrs443"], fields["rrs560"], fields["rrs665"])
        wave_missing = missing_fraction(
            fields["significantWaveHeightMeters"],
            fields["meanPeriodSeconds"],
            fields["meanDirectionDegrees"],
        )
        current_missing = missing_fraction(
            fields["currentEastMetersPerSecond"], fields["currentNorthMetersPerSecond"]
        )
        requested = {
            kind: [
                value.isoformat().replace("+00:00", "Z")
                for value in requested_range(kind, when)
            ]
            for kind in DATASETS
        }
        products = {}
        for kind, dataset in datasets.items():
            products[kind] = {
                "dataset": dataset_ids[kind],
                "variables": VARIABLES[kind],
                "validAt": times[kind],
                "requestedTimeRange": requested[kind],
                "nativeResolutionDegrees": {
                    "latitude": axis_step(dataset, ("latitude", "lat")),
                    "longitude": axis_step(dataset, ("longitude", "lon")),
                },
                "normalizedResolutionDegrees": step,
                "rawBytes": files[kind].stat().st_size,
                "fetchSeconds": round(fetch_seconds.get(kind, 0.0), 3),
                "normalizationSeconds": round(normalization_seconds[kind], 3),
                "missingFraction": round(
                    {"colour": colour_missing, "waves": wave_missing, "currents": current_missing}[
                        kind
                    ],
                    6,
                ),
            }
        return {
            "schemaVersion": 2,
            "provider": "Copernicus Marine Service",
            "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "coverage": list(bbox),
            "grid": {
                "west": west,
                "south": south,
                "east": east,
                "north": north,
                "stepDegrees": step,
                "width": int(longitudes.size),
                "height": int(latitudes.size),
                "order": "south-to-north rows, west-to-east columns",
            },
            "products": products,
            "fields": {
                "appearance": {
                    "validAt": times["colour"],
                    "sourceBandsNanometers": {"rrs443": 443, "rrs560": 555, "rrs665": 670},
                    "rrs443": fields["rrs443"],
                    "rrs560": fields["rrs560"],
                    "rrs665": fields["rrs665"],
                },
                "physics": {
                    "waveValidAt": times["waves"],
                    "currentValidAt": times["currents"],
                    "significantWaveHeightMeters": fields["significantWaveHeightMeters"],
                    "meanPeriodSeconds": fields["meanPeriodSeconds"],
                    "meanDirectionDegrees": fields["meanDirectionDegrees"],
                    "currentEastMetersPerSecond": fields["currentEastMetersPerSecond"],
                    "currentNorthMetersPerSecond": fields["currentNorthMetersPerSecond"],
                },
            },
        }
    finally:
        for dataset in datasets.values():
            dataset.close()


def write_json(path: Path, document: dict[str, Any]) -> None:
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
    bbox = parse_bbox(args.bbox)
    if args.step <= 0:
        raise ValueError("--step must be positive.")
    when = parse_time(args.time)
    dataset_ids = {
        "currents": args.currents_dataset,
        "waves": args.waves_dataset,
        "colour": args.colour_dataset,
    }
    fetch_seconds = {kind: 0.0 for kind in DATASETS}
    temporary: tempfile.TemporaryDirectory[str] | None = None
    if args.source_dir:
        files = source_files(args.source_dir)
    else:
        if args.raw_dir:
            args.raw_dir.mkdir(parents=True, exist_ok=True)
            work = args.raw_dir
        else:
            temporary = tempfile.TemporaryDirectory(prefix="jl-copernicus-")
            work = Path(temporary.name)
        files = {}
        for kind, dataset in dataset_ids.items():
            files[kind], fetch_seconds[kind] = fetch(kind, dataset, work, bbox, when)
    document = normalize(files, bbox, args.step, when, dataset_ids, fetch_seconds)
    write_json(args.output, document)
    summary = {
        "output": str(args.output),
        "schemaVersion": document["schemaVersion"],
        "gridCells": document["grid"]["width"] * document["grid"]["height"],
        "products": document["products"],
    }
    if args.metrics_output:
        write_json(args.metrics_output, summary)
    print(json.dumps(summary, indent=2))
    if temporary:
        temporary.cleanup()


if __name__ == "__main__":
    main()
