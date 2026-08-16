#!/usr/bin/env python3
"""Normalize real EUMETSAT MTG/MSG Level-2 cloud NetCDF into Jet Legends schema.

The worker consumes scientific CLM plus CTTH and optional OCA files downloaded
server-side through EUMDAC/Data Tailor. Inputs must expose geographic latitude
and longitude coordinates; RGB/WMS images are intentionally unsupported.
Credentials and access tokens never enter the output cache.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

import numpy as np
from netCDF4 import Dataset, Variable


ALIASES = {
    "mask": ("cloud_mask", "cloud_state", "clm", "cloudmask"),
    "height": ("cloud_top_height", "cth", "cloud_top_altitude"),
    "temperature": ("cloud_top_temperature", "ctt"),
    "pressure": ("cloud_top_pressure", "ctp"),
    "phase": ("cloud_phase", "phase", "cloud_top_phase"),
    "optical": ("cloud_optical_thickness", "cloud_optical_depth", "cot", "cod"),
    "quality": ("quality", "quality_flag", "overall_quality", "dqf"),
}


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--clm", type=Path, required=True)
    parser.add_argument("--ctth", type=Path, required=True)
    parser.add_argument("--oca", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--bbox", default="-65,-60,65,70")
    parser.add_argument("--step", type=float, default=0.5)
    parser.add_argument("--platform", default="MTG-I1")
    parser.add_argument("--provider", default="EUMETSAT")
    parser.add_argument("--product", default="FCI L2 CLM + CTTH + OCA")
    return parser.parse_args()


def parse_bbox(value: str) -> tuple[float, float, float, float]:
    result = tuple(float(item) for item in value.split(","))
    if len(result) != 4 or not (result[0] < result[2] and result[1] < result[3]):
        raise ValueError("--bbox must be increasing west,south,east,north.")
    return result  # type: ignore[return-value]


def variable(dataset: Dataset, aliases: Iterable[str], required: bool = True) -> Variable | None:
    lookup = {name.lower(): name for name in dataset.variables}
    for alias in aliases:
        if alias.lower() in lookup:
            return dataset.variables[lookup[alias.lower()]]
    if required:
        raise RuntimeError(
            f"Missing physical variable aliases {tuple(aliases)}; "
            f"available={tuple(dataset.variables)}"
        )
    return None


def coordinates(dataset: Dataset) -> tuple[np.ndarray, np.ndarray, str, str]:
    latitude = variable(dataset, ("latitude", "lat"))
    longitude = variable(dataset, ("longitude", "lon"))
    assert latitude is not None and longitude is not None
    latitudes = np.asarray(latitude[:], dtype=float).squeeze()
    longitudes = np.asarray(longitude[:], dtype=float).squeeze()
    if latitudes.ndim != 1 or longitudes.ndim != 1:
        raise RuntimeError(
            "EUMETSAT input must be geographically reprojected by Data Tailor with "
            "one-dimensional latitude/longitude axes; rendered WMS imagery is not accepted."
        )
    return latitudes, longitudes, latitude.name, longitude.name


def read_field(dataset: Dataset, aliases: Iterable[str], required: bool = True) -> np.ndarray | None:
    source = variable(dataset, aliases, required)
    if source is None:
        return None
    values = source[:]
    if np.ma.isMaskedArray(values):
        values = values.astype(np.float32).filled(np.nan)
    result = np.asarray(values, dtype=float).squeeze()
    while result.ndim > 2:
        result = result[-1]
    if result.ndim != 2:
        raise RuntimeError(f"{source.name} is not a two-dimensional geographic field.")
    return result


def nearest_indices(axis: np.ndarray, targets: np.ndarray) -> np.ndarray:
    descending = axis[0] > axis[-1]
    ordered = axis[::-1] if descending else axis
    upper = np.clip(np.searchsorted(ordered, targets, side="left"), 1, len(ordered) - 1)
    lower = upper - 1
    selected = np.where(
        np.abs(targets - ordered[lower]) <= np.abs(ordered[upper] - targets), lower, upper
    )
    return len(axis) - 1 - selected if descending else selected


def sample(field: np.ndarray | None, rows: np.ndarray, columns: np.ndarray) -> np.ndarray:
    if field is None:
        return np.full(len(rows), np.nan, dtype=float)
    return field[rows, columns]


def cloudy_values(mask_variable: Variable) -> set[int]:
    meanings = str(getattr(mask_variable, "flag_meanings", "")).lower().replace("-", "_").split()
    raw_values = np.asarray(getattr(mask_variable, "flag_values", []), dtype=int).reshape(-1)
    if meanings and len(meanings) == len(raw_values):
        selected = {
            int(value)
            for value, meaning in zip(raw_values, meanings, strict=False)
            if "cloud" in meaning and "clear" not in meaning
        }
        if selected:
            return selected
    raise RuntimeError(
        "Cloud-mask flags do not identify documented cloudy classes; refusing to guess from RGB or codes."
    )


def unit_scaled(values: np.ndarray, source: Variable | None, target: str) -> np.ndarray:
    if source is None:
        return values
    units = str(getattr(source, "units", "")).lower()
    if target == "meters" and units in ("km", "kilometer", "kilometers"):
        return values * 1_000
    if target == "hectopascals" and units in ("pa", "pascal", "pascals"):
        return values / 100
    return values


def phase_labels(values: np.ndarray, source: Variable | None) -> list[str | None]:
    if source is None:
        return [None] * len(values)
    meanings = str(getattr(source, "flag_meanings", "")).lower().replace("-", "_").split()
    flags = np.asarray(getattr(source, "flag_values", []), dtype=int).reshape(-1)
    mapping: dict[int, str] = {}
    for flag, meaning in zip(flags, meanings, strict=False):
        if "supercooled" in meaning:
            mapping[int(flag)] = "supercooled-liquid"
        elif "mixed" in meaning:
            mapping[int(flag)] = "mixed"
        elif "ice" in meaning:
            mapping[int(flag)] = "ice"
        elif "water" in meaning or "liquid" in meaning:
            mapping[int(flag)] = "liquid"
    return [mapping.get(int(value)) if math.isfinite(value) else None for value in values]


def observed_at(*datasets: Dataset) -> str:
    values = []
    for dataset in datasets:
        for name in ("time_coverage_start", "sensing_start", "date_created"):
            value = getattr(dataset, name, None)
            if value:
                values.append(str(value))
                break
    parsed = []
    for value in values:
        try:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
            parsed.append(value)
        except ValueError:
            continue
    if not parsed:
        raise RuntimeError("EUMETSAT inputs do not expose a valid sensing timestamp.")
    if len({value[:16] for value in parsed}) != 1:
        raise RuntimeError(f"EUMETSAT physical products are not time-aligned: {parsed}")
    return parsed[0].replace("+00:00", "Z")


def normalize(args: argparse.Namespace) -> dict:
    bbox = parse_bbox(args.bbox)
    if args.step <= 0:
        raise ValueError("--step must be positive.")
    with Dataset(args.clm) as clm, Dataset(args.ctth) as ctth:
        oca = Dataset(args.oca) if args.oca else None
        try:
            latitudes, longitudes, _, _ = coordinates(clm)
            cth_latitudes, cth_longitudes, _, _ = coordinates(ctth)
            if not np.allclose(latitudes, cth_latitudes) or not np.allclose(longitudes, cth_longitudes):
                raise RuntimeError("CLM and CTTH geographic grids differ; align them in Data Tailor first.")
            if oca:
                oca_latitudes, oca_longitudes, _, _ = coordinates(oca)
                if not np.allclose(latitudes, oca_latitudes) or not np.allclose(
                    longitudes, oca_longitudes
                ):
                    raise RuntimeError(
                        "OCA and CLM geographic grids differ; align them in Data Tailor first."
                    )
            west, south, east, north = bbox
            target_latitudes = np.arange(south, north + args.step * 0.25, args.step)
            target_longitudes = np.arange(west, east + args.step * 0.25, args.step)
            lon_grid, lat_grid = np.meshgrid(target_longitudes, target_latitudes)
            rows = nearest_indices(latitudes, lat_grid.ravel())
            columns = nearest_indices(longitudes, lon_grid.ravel())

            mask_source = variable(clm, ALIASES["mask"])
            assert mask_source is not None
            mask = sample(read_field(clm, ALIASES["mask"]), rows, columns)
            cloudy = np.isin(mask.astype(int), list(cloudy_values(mask_source)))

            height_source = variable(ctth, ALIASES["height"])
            temperature_source = variable(ctth, ALIASES["temperature"], False)
            pressure_source = variable(ctth, ALIASES["pressure"], False)
            height = unit_scaled(
                sample(read_field(ctth, ALIASES["height"]), rows, columns),
                height_source,
                "meters",
            )
            temperature = sample(
                read_field(ctth, ALIASES["temperature"], False), rows, columns
            )
            pressure = unit_scaled(
                sample(read_field(ctth, ALIASES["pressure"], False), rows, columns),
                pressure_source,
                "hectopascals",
            )

            phase_source = variable(oca, ALIASES["phase"], False) if oca else None
            optical_source = variable(oca, ALIASES["optical"], False) if oca else None
            phase = sample(read_field(oca, ALIASES["phase"], False), rows, columns) if oca else np.full(len(rows), np.nan)
            optical = sample(read_field(oca, ALIASES["optical"], False), rows, columns) if oca else np.full(len(rows), np.nan)
            phases = phase_labels(phase, phase_source)
            time = observed_at(clm, ctth, *([oca] if oca else []))

            cells = []
            for index, (latitude, longitude) in enumerate(zip(lat_grid.ravel(), lon_grid.ravel(), strict=False)):
                top = height[index] if cloudy[index] and math.isfinite(height[index]) else math.nan
                cell = {
                    "latitude": round(float(latitude), 4),
                    "longitude": round(float(longitude), 4),
                    "observedAt": time,
                    "lowCoverage": 1.0 if cloudy[index] and top < 3_000 else 0.0,
                    "midCoverage": 1.0 if cloudy[index] and 3_000 <= top < 7_000 else 0.0,
                    "highCoverage": 1.0 if cloudy[index] and top >= 7_000 else 0.0,
                    "opticalThickness": round(float(optical[index]), 3) if cloudy[index] and math.isfinite(optical[index]) else 0.0,
                    "confidence": 0.82 if cloudy[index] else 0.88,
                    "source": "eumetsat-geostationary-physical-l2",
                    "provider": args.provider,
                    "satellite": args.platform,
                    "product": args.product,
                    "horizontalResolutionMeters": 2_000,
                    "observedFields": ["cloud-mask", "cloud-top-height"]
                    + (["cloud-top-temperature"] if temperature_source else [])
                    + (["cloud-top-pressure"] if pressure_source else [])
                    + (["cloud-phase"] if phase_source else [])
                    + (["cloud-optical-depth"] if optical_source else []),
                }
                optional = {
                    "cloudTopHeightMetersMSL": round(float(top), 1) if math.isfinite(top) else None,
                    "cloudTopTemperatureKelvin": round(float(temperature[index]), 2) if cloudy[index] and math.isfinite(temperature[index]) else None,
                    "cloudTopPressureHectopascals": round(float(pressure[index]), 2) if cloudy[index] and math.isfinite(pressure[index]) else None,
                    "phase": phases[index] if cloudy[index] else None,
                }
                cell.update({key: value for key, value in optional.items() if value is not None})
                cells.append(cell)

            return {
                "schemaVersion": 1,
                "provider": f"{args.provider} {args.platform}",
                "source": "EUMETSAT Data Store scientific Level-2 NetCDF",
                "observedAt": time,
                "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                "coverage": list(bbox),
                "gridStepDegrees": args.step,
                "products": {
                    "clm": {"collection": "EO:EUM:DAT:0678", "file": args.clm.name},
                    "ctth": {"collection": "EO:EUM:DAT:0681", "file": args.ctth.name},
                    **({"oca": {"collection": "EO:EUM:DAT:0684", "file": args.oca.name}} if args.oca else {}),
                },
                "cells": cells,
            }
        finally:
            if oca:
                oca.close()


def write_json_atomic(path: Path, document: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False
    ) as handle:
        temporary = Path(handle.name)
        handle.write(json.dumps(document, separators=(",", ":")) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def main() -> None:
    args = arguments()
    document = normalize(args)
    write_json_atomic(args.output, document)
    print(
        json.dumps(
            {
                "output": str(args.output),
                "provider": document["provider"],
                "observedAt": document["observedAt"],
                "cells": len(document["cells"]),
                "products": list(document["products"]),
            }
        )
    )


if __name__ == "__main__":
    main()
