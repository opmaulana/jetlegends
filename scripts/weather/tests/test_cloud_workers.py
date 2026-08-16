from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from netCDF4 import Dataset


ROOT = Path(__file__).parents[1]


def load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


goes = load("fetch_goes_cloud", "fetch-goes-cloud.py")
eumetsat = load("fetch_eumetsat_cloud", "fetch-eumetsat-cloud.py")


class GoesWorkerTests(unittest.TestCase):
    def test_satellite_selects_the_matching_official_noaa_bucket(self) -> None:
        with patch.object(goes, "run", return_value="") as mocked:
            goes.list_prefix("goes18", "ABI-L2-ACMF", datetime(2026, 8, 16, tzinfo=timezone.utc))
        command = mocked.call_args.args
        self.assertIn("s3://noaa-goes18/ABI-L2-ACMF/2026/228/00/", command)
        self.assertIn("--no-sign-request", command)

    def test_atomic_writer_replaces_a_complete_json_document(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "cloud.json"
            output.write_text("old", encoding="utf-8")
            goes.write_json_atomic(output, {"schemaVersion": 1, "provider": "NOAA"})
            self.assertEqual(json.loads(output.read_text()), {"schemaVersion": 1, "provider": "NOAA"})
            self.assertEqual(list(output.parent.glob(".cloud.json.*")), [])


class EumetsatWorkerTests(unittest.TestCase):
    def test_normalizes_only_documented_physical_level_two_fields(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            clm = root / "clm.nc"
            ctth = root / "ctth.nc"
            make_eumetsat_inputs(clm, ctth, documented_flags=True)
            args = SimpleNamespace(
                clm=clm,
                ctth=ctth,
                oca=None,
                bbox="0,0,1,1",
                step=1,
                platform="MTG-I1",
                provider="EUMETSAT",
                product="FCI L2 CLM + CTTH",
            )

            document = eumetsat.normalize(args)

            self.assertEqual(document["provider"], "EUMETSAT MTG-I1")
            self.assertEqual(len(document["cells"]), 4)
            self.assertEqual(document["cells"][1]["cloudTopHeightMetersMSL"], 8000)
            self.assertEqual(document["cells"][1]["cloudTopPressureHectopascals"], 450)
            self.assertIn("cloud-top-temperature", document["cells"][1]["observedFields"])
            self.assertNotIn("cloud-phase", document["cells"][1]["observedFields"])

    def test_refuses_undocumented_mask_codes_instead_of_guessing_from_pixels(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            clm = root / "clm.nc"
            ctth = root / "ctth.nc"
            make_eumetsat_inputs(clm, ctth, documented_flags=False)
            args = SimpleNamespace(
                clm=clm,
                ctth=ctth,
                oca=None,
                bbox="0,0,1,1",
                step=1,
                platform="MTG-I1",
                provider="EUMETSAT",
                product="FCI L2 CLM + CTTH",
            )
            with self.assertRaisesRegex(RuntimeError, "refusing to guess"):
                eumetsat.normalize(args)


def make_eumetsat_inputs(clm_path: Path, ctth_path: Path, documented_flags: bool) -> None:
    for path, cloud_mask in ((clm_path, True), (ctth_path, False)):
        with Dataset(path, "w") as dataset:
            dataset.createDimension("latitude", 2)
            dataset.createDimension("longitude", 2)
            latitude = dataset.createVariable("latitude", "f4", ("latitude",))
            longitude = dataset.createVariable("longitude", "f4", ("longitude",))
            latitude[:] = np.array([0, 1], dtype=np.float32)
            longitude[:] = np.array([0, 1], dtype=np.float32)
            dataset.time_coverage_start = "2026-08-16T17:50:00Z"
            if cloud_mask:
                mask = dataset.createVariable("cloud_mask", "i2", ("latitude", "longitude"))
                mask[:] = np.array([[0, 1], [1, 0]], dtype=np.int16)
                if documented_flags:
                    mask.flag_values = np.array([0, 1], dtype=np.int16)
                    mask.flag_meanings = "clear cloudy"
            else:
                height = dataset.createVariable("cloud_top_height", "f4", ("latitude", "longitude"))
                height.units = "km"
                height[:] = np.array([[1, 8], [4, 1]], dtype=np.float32)
                temperature = dataset.createVariable("cloud_top_temperature", "f4", ("latitude", "longitude"))
                temperature.units = "K"
                temperature[:] = np.array([[280, 230], [260, 280]], dtype=np.float32)
                pressure = dataset.createVariable("cloud_top_pressure", "f4", ("latitude", "longitude"))
                pressure.units = "Pa"
                pressure[:] = np.array([[90000, 45000], [65000, 90000]], dtype=np.float32)


if __name__ == "__main__":
    unittest.main()
