#!/usr/bin/env python3
"""Build and atomically publish Jet Legends live planetary caches.

Scientific workers run in a private staging directory. A complete revision is
renamed into place first and the small browser manifest is replaced last, so a
failed download or normalization can never expose a partial deployment.
Credentials remain owned by the official provider clients and never enter the
cache or manifest.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONFIG = Path(__file__).with_name("live-regions.json")
SECRET_PATTERN = re.compile(r"(?:password|secret|token|authorization)[\s\"'=:\?&]", re.I)
PHYSICAL_CLOUD_FIELDS = (
    "cloud-mask",
    "cloud-top-height",
    "cloud-top-temperature",
    "cloud-top-pressure",
    "cloud-phase",
    "cloud-optical-depth",
)


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--output-root", type=Path, default=ROOT / "public/world/live")
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--revision")
    parser.add_argument("--time", help="UTC upper bound passed to Copernicus Marine")
    parser.add_argument("--existing-root", type=Path, help="Use pre-normalized domain/id.json caches")
    parser.add_argument(
        "--eumetsat-source-root",
        type=Path,
        help="Private directory containing REGION/clm.nc, ctth.nc, and optional oca.nc",
    )
    parser.add_argument("--retain", type=int, default=3)
    return parser.parse_args()


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def load_json(path: Path) -> dict[str, Any]:
    with path.open(encoding="utf-8") as handle:
        value = json.load(handle)
    if not isinstance(value, dict):
        raise RuntimeError(f"{path} is not a JSON object.")
    return value


def write_json_atomic(path: Path, document: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(document, separators=(",", ":"), sort_keys=True) + "\n"
    if SECRET_PATTERN.search(payload):
        raise RuntimeError(f"Refusing to publish secret-bearing document {path}.")
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False
    ) as handle:
        temporary = Path(handle.name)
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def bbox_arg(region: dict[str, Any]) -> str:
    bounds = region.get("bbox")
    if (
        not isinstance(bounds, list)
        or len(bounds) != 4
        or not all(isinstance(value, (int, float)) for value in bounds)
        or bounds[0] >= bounds[2]
        or bounds[1] >= bounds[3]
    ):
        raise RuntimeError(f"Region {region.get('id', '<unknown>')} has an invalid bbox.")
    return ",".join(str(value) for value in bounds)


def normalized_cell_count(region: dict[str, Any]) -> int:
    bounds = region["bbox"]
    step = float(region.get("step", 0.25))
    if step <= 0:
        raise RuntimeError(f"Region {region['id']} has a non-positive normalized step.")
    width = int((bounds[2] - bounds[0]) / step + 1e-8) + 1
    height = int((bounds[3] - bounds[1]) / step + 1e-8) + 1
    return width * height


def run_worker(command: list[str]) -> None:
    subprocess.run(command, cwd=ROOT, check=True)


def materialize_existing(existing_root: Path, domain: str, region_id: str, output: Path) -> None:
    source = existing_root / domain / f"{region_id}.json"
    if not source.is_file():
        raise RuntimeError(f"Missing pre-normalized cache {source}.")
    output.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, output)


def build_ocean_cache(
    region: dict[str, Any], output: Path, args: argparse.Namespace
) -> dict[str, Any]:
    if args.existing_root:
        materialize_existing(args.existing_root, "ocean", region["id"], output)
    else:
        command = [
            args.python,
            str(ROOT / "scripts/ocean/fetch-copernicus-ocean.py"),
            "--output",
            str(output),
            f"--bbox={bbox_arg(region)}",
            "--step",
            str(region.get("step", 0.25)),
        ]
        anchor_time = args.time or getattr(args, "anchor_time", None)
        if anchor_time:
            command.extend(["--time", anchor_time])
        run_worker(command)
    document = load_json(output)
    validate_ocean_cache(document, region)
    return document


def build_weather_cache(
    region: dict[str, Any], output: Path, args: argparse.Namespace
) -> dict[str, Any] | None:
    if args.existing_root:
        source = args.existing_root / "weather" / f"{region['id']}.json"
        if region.get("optional") and not source.is_file():
            return None
        materialize_existing(args.existing_root, "weather", region["id"], output)
    elif region.get("kind") == "goes":
        command = [
            args.python,
            str(ROOT / "scripts/weather/fetch-goes-cloud.py"),
            "--output",
            str(output),
            "--satellite",
            str(region["satellite"]),
            f"--bbox={bbox_arg(region)}",
            "--step",
            str(region.get("step", 0.5)),
            "--work-dir",
            str(output.parents[1] / "_raw" / str(region["satellite"])),
        ]
        anchor_time = args.time or getattr(args, "anchor_time", None)
        if anchor_time:
            command.extend(["--scan-time", anchor_time])
        run_worker(command)
    elif region.get("kind") == "eumetsat":
        source = args.eumetsat_source_root / region["id"] if args.eumetsat_source_root else None
        if source is None or not (source / "clm.nc").is_file() or not (source / "ctth.nc").is_file():
            if region.get("optional"):
                return None
            raise RuntimeError(f"Missing scientific EUMETSAT inputs for {region['id']}.")
        command = [
            args.python,
            str(ROOT / "scripts/weather/fetch-eumetsat-cloud.py"),
            "--clm",
            str(source / "clm.nc"),
            "--ctth",
            str(source / "ctth.nc"),
            "--output",
            str(output),
            f"--bbox={bbox_arg(region)}",
            "--step",
            str(region.get("step", 0.5)),
            "--platform",
            str(region.get("platform", "MTG-I1")),
        ]
        if (source / "oca.nc").is_file():
            command.extend(["--oca", str(source / "oca.nc")])
        run_worker(command)
    else:
        raise RuntimeError(f"Unknown weather worker kind {region.get('kind')}.")
    document = load_json(output)
    validate_weather_cache(document, region)
    return document


def validate_ocean_cache(document: dict[str, Any], region: dict[str, Any]) -> None:
    grid = document.get("grid", {})
    fields = document.get("fields", {})
    physics = fields.get("physics", {})
    appearance = fields.get("appearance", {})
    if (
        document.get("schemaVersion") != 2
        or document.get("coverage") != region.get("bbox")
        or not grid.get("width")
        or not grid.get("height")
        or grid.get("width", 0) * grid.get("height", 0) > 25_000
        or not appearance.get("validAt")
        or not physics.get("waveValidAt")
        or not physics.get("currentValidAt")
    ):
        raise RuntimeError(f"Ocean region {region['id']} failed schema/time validation.")


def validate_weather_cache(document: dict[str, Any], region: dict[str, Any]) -> None:
    if (
        document.get("schemaVersion") != 1
        or document.get("coverage") != region.get("bbox")
        or not document.get("observedAt")
        or not isinstance(document.get("cells"), list)
        or not document["cells"]
        or len(document["cells"]) > 20_000
    ):
        raise RuntimeError(f"Weather region {region['id']} failed schema/coverage validation.")
    observed = set(document["cells"][0].get("observedFields", ()))
    if not {"cloud-mask", "cloud-top-height"}.issubset(observed):
        raise RuntimeError(f"Weather region {region['id']} is not a physical Level-2 cache.")


def ocean_manifest_region(
    region: dict[str, Any], document: dict[str, Any], url: str, size: int
) -> dict[str, Any]:
    products = document["products"]
    fields = document["fields"]
    resolution = document["grid"]["stepDegrees"]
    field = lambda dataset, valid: {
        "dataset": products[dataset]["dataset"],
        "validTime": valid,
        "url": url,
        "nativeResolutionDegrees": max(
            products[dataset].get("nativeResolutionDegrees", {}).values(), default=0
        ),
        "normalizedResolutionDegrees": resolution,
    }
    return {
        "id": region["id"],
        "bbox": region["bbox"],
        "provider": document["provider"],
        "url": url,
        "confidence": region.get("confidence", 0.88),
        "featherDegrees": region.get("featherDegrees", 2),
        "estimatedBytes": size,
        "colour": field("colour", fields["appearance"]["validAt"]),
        "waves": field("waves", fields["physics"]["waveValidAt"]),
        "currents": field("currents", fields["physics"]["currentValidAt"]),
    }


def weather_manifest_region(
    region: dict[str, Any], document: dict[str, Any], url: str, size: int
) -> dict[str, Any]:
    first = document["cells"][0]
    physical = [field for field in PHYSICAL_CLOUD_FIELDS if field in first["observedFields"]]
    return {
        "id": region["id"],
        "bbox": region["bbox"],
        "provider": first.get("provider", document["provider"]),
        "satellite": first.get("satellite", region.get("platform", region.get("satellite"))),
        "product": first.get("product", "physical cloud analysis"),
        "validTime": document["observedAt"],
        "updateTime": document["generatedAt"],
        "resolutionDegrees": document["gridStepDegrees"],
        "url": url,
        "confidence": region.get("confidence", 0.9),
        "physicalFields": physical,
        "featherDegrees": region.get("featherDegrees", 3),
        "estimatedBytes": size,
    }


def prune_revisions(revisions: Path, keep: int) -> None:
    entries = sorted((path for path in revisions.iterdir() if path.is_dir()), reverse=True)
    for obsolete in entries[max(1, keep) :]:
        shutil.rmtree(obsolete)


def publish_live_world(args: argparse.Namespace) -> dict[str, Any]:
    config = load_json(args.config)
    if config.get("schemaVersion") != 1:
        raise RuntimeError("Live region configuration has an unsupported schema.")
    for region in config.get("ocean", []):
        bbox_arg(region)
        cells = normalized_cell_count(region)
        if cells > 25_000:
            raise RuntimeError(
                f"Ocean region {region['id']} would produce {cells} cells, above the 25,000-cell runtime cap."
            )
    for region in config.get("weather", []):
        bbox_arg(region)
        cells = normalized_cell_count(region)
        if cells > 20_000:
            raise RuntimeError(
                f"Weather region {region['id']} would produce {cells} cells, above the 20,000-cell runtime cap."
            )
    revision = args.revision or utc_now().strftime("%Y%m%dT%H%M%SZ")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", revision):
        raise RuntimeError("Revision may contain only letters, numbers, dots, underscores, and dashes.")
    output_root = args.output_root.resolve()
    revisions = output_root / "revisions"
    revisions.mkdir(parents=True, exist_ok=True)
    final_revision = revisions / revision
    if final_revision.exists():
        raise RuntimeError(f"Revision {revision} already exists.")

    staging = Path(tempfile.mkdtemp(prefix=f".{revision}.", dir=revisions))
    generated = utc_now().isoformat().replace("+00:00", "Z")
    args.anchor_time = generated
    manifest: dict[str, Any] = {
        "schemaVersion": 1,
        "revision": revision,
        "generatedAt": generated,
        "weather": {"regions": []},
        "ocean": {"regions": []},
    }
    try:
        for region in config.get("ocean", []):
            target = staging / "ocean" / f"{region['id']}.json"
            document = build_ocean_cache(region, target, args)
            url = f"/world/live/revisions/{revision}/ocean/{region['id']}.json"
            manifest["ocean"]["regions"].append(
                ocean_manifest_region(region, document, url, target.stat().st_size)
            )
        for region in config.get("weather", []):
            target = staging / "weather" / f"{region['id']}.json"
            document = build_weather_cache(region, target, args)
            if document is None:
                continue
            url = f"/world/live/revisions/{revision}/weather/{region['id']}.json"
            manifest["weather"]["regions"].append(
                weather_manifest_region(region, document, url, target.stat().st_size)
            )
        raw = staging / "_raw"
        if raw.exists():
            shutil.rmtree(raw)
        write_json_atomic(staging / "manifest.snapshot.json", manifest)
        os.replace(staging, final_revision)
        write_json_atomic(output_root / "manifest.json", manifest)
        prune_revisions(revisions, args.retain)
        return manifest
    except BaseException:
        if staging.exists():
            shutil.rmtree(staging)
        raise


def main() -> None:
    manifest = publish_live_world(arguments())
    print(
        json.dumps(
            {
                "revision": manifest["revision"],
                "weatherRegions": len(manifest["weather"]["regions"]),
                "oceanRegions": len(manifest["ocean"]["regions"]),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
