from __future__ import annotations

import argparse
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[1] / "update-live-world.py"
SPEC = importlib.util.spec_from_file_location("update_live_world", SCRIPT)
assert SPEC and SPEC.loader
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


def write(path: Path, document: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document), encoding="utf-8")


def ocean_document(bbox: list[float]) -> dict:
    return {
        "schemaVersion": 2,
        "provider": "Copernicus Marine Service",
        "generatedAt": "2026-08-16T15:05:00Z",
        "coverage": bbox,
        "grid": {"west": bbox[0], "south": bbox[1], "east": bbox[2], "north": bbox[3], "stepDegrees": 1, "width": 2, "height": 2},
        "products": {
            "colour": {"dataset": "colour", "nativeResolutionDegrees": {"latitude": 0.04, "longitude": 0.04}},
            "waves": {"dataset": "waves", "nativeResolutionDegrees": {"latitude": 0.08, "longitude": 0.08}},
            "currents": {"dataset": "currents", "nativeResolutionDegrees": {"latitude": 0.08, "longitude": 0.08}},
        },
        "fields": {
            "appearance": {"validAt": "2026-08-15T00:00:00Z"},
            "physics": {"waveValidAt": "2026-08-16T15:00:00Z", "currentValidAt": "2026-08-16T12:00:00Z"},
        },
    }


def weather_document(bbox: list[float]) -> dict:
    return {
        "schemaVersion": 1,
        "provider": "NOAA GOES-19 ABI",
        "observedAt": "2026-08-16T17:50:00Z",
        "generatedAt": "2026-08-16T18:00:00Z",
        "coverage": bbox,
        "gridStepDegrees": 1,
        "cells": [{
            "provider": "NOAA",
            "satellite": "GOES-19",
            "product": "ABI-L2 physical cloud composite",
            "observedFields": ["cloud-mask", "cloud-top-height", "cloud-phase"],
        }],
    }


def args(config: Path, output: Path, existing: Path, revision: str) -> argparse.Namespace:
    return argparse.Namespace(
        config=config,
        output_root=output,
        python="python3",
        revision=revision,
        time=None,
        existing_root=existing,
        eumetsat_source_root=None,
        retain=2,
    )


class LiveWorldPublisherTests(unittest.TestCase):
    def test_publishes_versioned_caches_then_independent_time_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bbox = [0, 0, 1, 1]
            config = root / "regions.json"
            write(config, {"schemaVersion": 1, "ocean": [{"id": "sea", "bbox": bbox}], "weather": [{"id": "sky", "kind": "goes", "bbox": bbox}]})
            write(root / "existing/ocean/sea.json", ocean_document(bbox))
            write(root / "existing/weather/sky.json", weather_document(bbox))

            manifest = worker.publish_live_world(args(config, root / "live", root / "existing", "rev-a"))

            self.assertEqual(manifest["ocean"]["regions"][0]["colour"]["validTime"], "2026-08-15T00:00:00Z")
            self.assertEqual(manifest["ocean"]["regions"][0]["waves"]["validTime"], "2026-08-16T15:00:00Z")
            self.assertEqual(manifest["ocean"]["regions"][0]["currents"]["validTime"], "2026-08-16T12:00:00Z")
            self.assertEqual(manifest["weather"]["regions"][0]["physicalFields"], ["cloud-mask", "cloud-top-height", "cloud-phase"])
            self.assertTrue((root / "live/revisions/rev-a/ocean/sea.json").is_file())
            self.assertEqual(json.loads((root / "live/manifest.json").read_text())["revision"], "rev-a")

    def test_failed_refresh_retains_last_valid_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bbox = [0, 0, 1, 1]
            config = root / "regions.json"
            write(config, {"schemaVersion": 1, "ocean": [{"id": "sea", "bbox": bbox}], "weather": []})
            write(root / "existing/ocean/sea.json", ocean_document(bbox))
            worker.publish_live_world(args(config, root / "live", root / "existing", "good"))
            before = (root / "live/manifest.json").read_bytes()
            (root / "existing/ocean/sea.json").unlink()

            with self.assertRaisesRegex(RuntimeError, "Missing pre-normalized"):
                worker.publish_live_world(args(config, root / "live", root / "existing", "failed"))

            self.assertEqual((root / "live/manifest.json").read_bytes(), before)
            self.assertFalse((root / "live/revisions/failed").exists())

    def test_secret_scan_rejects_manifest_material(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(RuntimeError, "secret-bearing"):
                worker.write_json_atomic(Path(temporary) / "manifest.json", {"url": "/x?token=bad"})

    def test_region_budget_is_rejected_before_any_worker_runs(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / "regions.json"
            write(
                config,
                {
                    "schemaVersion": 1,
                    "ocean": [{"id": "too-large", "bbox": [-180, -80, 180, 80], "step": 0.25}],
                    "weather": [],
                },
            )
            with self.assertRaisesRegex(RuntimeError, "25,000-cell runtime cap"):
                worker.publish_live_world(args(config, root / "live", root / "missing", "large"))
            self.assertFalse((root / "live/revisions/large").exists())

    def test_weather_region_budget_is_rejected_before_any_worker_runs(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / "regions.json"
            write(
                config,
                {
                    "schemaVersion": 1,
                    "ocean": [],
                    "weather": [
                        {"id": "too-large", "kind": "goes", "bbox": [-180, -80, 180, 80], "step": 0.5}
                    ],
                },
            )
            with self.assertRaisesRegex(RuntimeError, "20,000-cell runtime cap"):
                worker.publish_live_world(args(config, root / "live", root / "missing", "large"))
            self.assertFalse((root / "live/revisions/large").exists())


if __name__ == "__main__":
    unittest.main()
