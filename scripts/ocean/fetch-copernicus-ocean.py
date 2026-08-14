#!/usr/bin/env python3
"""Build a bounded browser cache from Copernicus Marine subset products.

Raw NetCDF and credentials stay server-side. The emitted JSON is a compact
regular grid consumed by CachedOceanDataProvider. Use --source-dir for an
already-downloaded/offline subset, or let the official Toolbox fetch it.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import xarray as xr


DATASETS = {
    "currents": "cmems_mod_glo_phy-cur_anfc_0.083deg_PT6H-i",
    "waves": "cmems_mod_glo_wav_anfc_0.083deg_PT3H-i",
    "colour": "cmems_obs-oc_glo_bgc-reflectance_nrt_l4-multi-4km_P1M",
}
VARIABLES = {
    "currents": ["uo", "vo"],
    "waves": ["VHM0", "VTM10", "VMDR"],
    "colour": ["RRS443", "RRS560", "RRS665"],
}


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--source-dir", type=Path)
    parser.add_argument("--bbox", default="-100,10,-30,60")
    parser.add_argument("--step", type=float, default=0.5)
    parser.add_argument("--time", help="UTC ISO target; defaults to current UTC")
    parser.add_argument("--currents-dataset", default=DATASETS["currents"])
    parser.add_argument("--waves-dataset", default=DATASETS["waves"])
    parser.add_argument("--colour-dataset", default=DATASETS["colour"])
    return parser.parse_args()


def fetch(kind: str, dataset: str, target: Path, bbox: tuple[float, ...], when: datetime) -> Path:
    username = os.getenv("COPERNICUSMARINE_SERVICE_USERNAME")
    password = os.getenv("COPERNICUSMARINE_SERVICE_PASSWORD")
    if not username or not password:
        raise RuntimeError(
            "Copernicus credentials are absent. Set COPERNICUSMARINE_SERVICE_USERNAME "
            "and COPERNICUSMARINE_SERVICE_PASSWORD on the cache worker, never in Vite."
        )
    west, south, east, north = bbox
    filename = f"{kind}.nc"
    command = [
        "copernicusmarine",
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
        (when - timedelta(days=35 if kind == "colour" else 2)).isoformat(),
        "--end-datetime",
        when.isoformat(),
        "--output-directory",
        str(target),
        "--output-filename",
        filename,
        "--force-download",
    ]
    for variable in VARIABLES[kind]:
        command.extend(["--variable", variable])
    subprocess.run(command, check=True)
    return target / filename


def source_files(source: Path) -> dict[str, Path]:
    files = {kind: source / f"{kind}.nc" for kind in DATASETS}
    missing = [str(path) for path in files.values() if not path.exists()]
    if missing:
        raise RuntimeError(f"Missing offline Copernicus subsets: {', '.join(missing)}")
    return files


def coordinate(dataset: xr.Dataset, names: tuple[str, ...]) -> str:
    for name in names:
        if name in dataset.coords:
            return name
    raise RuntimeError(f"Dataset lacks coordinate aliases {names}.")


def variable(dataset: xr.Dataset, aliases: tuple[str, ...]) -> xr.DataArray | None:
    lookup = {name.lower(): name for name in dataset.data_vars}
    for alias in aliases:
        if alias.lower() in lookup:
            return dataset[lookup[alias.lower()]]
    return None


def at(dataset: xr.Dataset, aliases: tuple[str, ...], latitude: float, longitude: float) -> float | None:
    value = variable(dataset, aliases)
    if value is None:
        return None
    latitude_name = coordinate(dataset, ("latitude", "lat"))
    longitude_name = coordinate(dataset, ("longitude", "lon"))
    selection = value.sel({latitude_name: latitude, longitude_name: longitude}, method="nearest")
    for dimension in tuple(selection.dims):
        # Latest time, but the first (surface) ocean depth. Selecting the last
        # depth would silently turn surface currents into abyssal currents.
        index = 0 if dimension.lower() in ("depth", "depthu", "depthv") else -1
        selection = selection.isel({dimension: index})
    result = float(selection.values)
    return result if math.isfinite(result) else None


def valid_time(dataset: xr.Dataset, fallback: datetime) -> str:
    for name in ("time", "valid_time"):
        if name in dataset.coords and dataset[name].size:
            value = np.asarray(dataset[name].values).reshape(-1)[-1]
            return np.datetime_as_string(value, unit="s") + "Z"
    return fallback.isoformat().replace("+00:00", "Z")


def normalize(
    files: dict[str, Path],
    bbox: tuple[float, float, float, float],
    step: float,
    when: datetime,
    dataset_ids: dict[str, str],
) -> dict:
    datasets = {kind: xr.open_dataset(path) for kind, path in files.items()}
    try:
        times = {kind: valid_time(dataset, when) for kind, dataset in datasets.items()}
        west, south, east, north = bbox
        cells = []
        for latitude in np.arange(south, north + step * 0.25, step):
            for longitude in np.arange(west, east + step * 0.25, step):
                rrs443 = at(datasets["colour"], ("RRS443", "rrs443"), latitude, longitude)
                rrs560 = at(datasets["colour"], ("RRS560", "rrs560"), latitude, longitude)
                rrs665 = at(datasets["colour"], ("RRS665", "rrs665"), latitude, longitude)
                wave_height = at(datasets["waves"], ("VHM0", "swh"), latitude, longitude)
                period = at(datasets["waves"], ("VTM10", "mwp"), latitude, longitude)
                direction = at(datasets["waves"], ("VMDR", "mwd"), latitude, longitude)
                current_east = at(datasets["currents"], ("uo",), latitude, longitude)
                current_north = at(datasets["currents"], ("vo",), latitude, longitude)
                if all(
                    value is None
                    for value in (rrs443, rrs560, rrs665, wave_height, current_east, current_north)
                ):
                    continue
                valid_at = max(times.values())
                cell = {
                    "latitude": round(float(latitude), 4),
                    "longitude": round(float(longitude), 4),
                    "validAt": valid_at,
                    "product": "Copernicus Marine ocean colour + waves + currents",
                }
                if all(value is not None for value in (rrs443, rrs560, rrs665)):
                    chlorophyll = at(datasets["colour"], ("CHL", "chl"), latitude, longitude)
                    cell["appearance"] = {
                        "rrs443": rrs443,
                        "rrs560": rrs560,
                        "rrs665": rrs665,
                        **(
                            {"chlorophyllMilligramsPerCubicMeter": chlorophyll}
                            if chlorophyll is not None
                            else {}
                        ),
                        "confidence": 0.88,
                        "source": "copernicus-marine",
                        "validTime": times["colour"],
                    }
                if wave_height is not None and period is not None and direction is not None:
                    cell["physics"] = {
                        "significantWaveHeightMeters": max(0, wave_height),
                        "meanPeriodSeconds": max(1, period),
                        "meanDirectionRadians": math.radians(direction),
                        "windSpeedMetersPerSecond": 0,
                        "currentEastMetersPerSecond": current_east or 0,
                        "currentNorthMetersPerSecond": current_north or 0,
                        "validTime": times["waves"],
                        "source": "copernicus-marine",
                    }
                cells.append(cell)
        return {
            "schemaVersion": 1,
            "provider": "Copernicus Marine Service",
            "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "coverage": list(bbox),
            "gridStepDegrees": step,
            "products": {
                kind: {"dataset": dataset_ids[kind], "validAt": times[kind]}
                for kind in DATASETS
            },
            "cells": cells,
        }
    finally:
        for dataset in datasets.values():
            dataset.close()


def main() -> None:
    args = arguments()
    bbox = tuple(float(value) for value in args.bbox.split(","))
    if len(bbox) != 4 or args.step <= 0:
        raise ValueError("--bbox must be west,south,east,north and --step must be positive.")
    when = (
        datetime.fromisoformat(args.time.replace("Z", "+00:00"))
        if args.time
        else datetime.now(timezone.utc)
    )
    dataset_ids = {
        "currents": args.currents_dataset,
        "waves": args.waves_dataset,
        "colour": args.colour_dataset,
    }
    if args.source_dir:
        files = source_files(args.source_dir)
        temporary = None
    else:
        temporary = tempfile.TemporaryDirectory(prefix="jl-copernicus-")
        work = Path(temporary.name)
        files = {
            kind: fetch(kind, dataset, work, bbox, when) for kind, dataset in dataset_ids.items()
        }
    document = normalize(files, bbox, args.step, when, dataset_ids)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(document, separators=(",", ":")) + "\n")
    print(json.dumps({"output": str(args.output), "cells": len(document["cells"])}))
    if temporary:
        temporary.cleanup()


if __name__ == "__main__":
    main()
