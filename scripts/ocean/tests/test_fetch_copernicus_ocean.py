from __future__ import annotations

import importlib.util
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import xarray as xr


SCRIPT = Path(__file__).parents[1] / "fetch-copernicus-ocean.py"
SPEC = importlib.util.spec_from_file_location("fetch_copernicus_ocean", SCRIPT)
assert SPEC and SPEC.loader
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


class CopernicusOceanWorkerTests(unittest.TestCase):
    def test_current_cli_contract_uses_toolbox_auth_discovery(self) -> None:
        dataset_override = "acceptance-colour-dataset"
        command = worker.subset_command(
            "colour",
            dataset_override,
            Path("/tmp/jl-ocean-worker-test"),
            (-75.0, 34.0, -60.0, 45.0),
            datetime(2026, 8, 16, tzinfo=timezone.utc),
        )
        self.assertIn("--overwrite", command)
        self.assertNotIn("--force-download", command)
        self.assertFalse(any("username" in value or "password" in value for value in command))
        self.assertEqual(command[command.index("--dataset-id") + 1], dataset_override)
        self.assertEqual(command[command.index("--minimum-longitude") + 1], "-75.0")
        self.assertEqual(command[command.index("--start-datetime") + 1], "2026-08-12T00:00:00+00:00")
        self.assertIn("RRS555", command)
        self.assertIn("RRS670", command)

    def test_bbox_time_and_offline_source_contract(self) -> None:
        self.assertEqual(worker.parse_bbox("-75,34,-60,45"), (-75.0, 34.0, -60.0, 45.0))
        with self.assertRaisesRegex(ValueError, "west,south,east,north"):
            worker.parse_bbox("-75,34,-60")
        with self.assertRaisesRegex(ValueError, "increasing bounds"):
            worker.parse_bbox("-60,34,-75,45")
        self.assertEqual(
            worker.parse_time("2026-08-16T12:00:00Z").isoformat(),
            "2026-08-16T12:00:00+00:00",
        )
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            with self.assertRaisesRegex(RuntimeError, "currents.nc"):
                worker.source_files(source)
            for kind in worker.DATASETS:
                (source / f"{kind}.nc").touch()
            self.assertEqual(set(worker.source_files(source)), set(worker.DATASETS))

    def test_coordinate_aliases_and_valid_time_alias(self) -> None:
        dataset = xr.Dataset(
            {"uo": (("valid_time", "lat", "lon"), [[[1.0, np.nan]]])},
            coords={
                "valid_time": np.array(["2026-08-16T12:00"], dtype="datetime64[m]"),
                "lat": [3.0],
                "lon": [4.0, 5.0],
            },
        )
        self.assertEqual(worker.coordinate(dataset, ("latitude", "lat")), "lat")
        self.assertEqual(worker.coordinate(dataset, ("longitude", "lon")), "lon")
        self.assertEqual(
            worker.latest_valid_time(dataset, datetime(2026, 1, 1, tzinfo=timezone.utc)),
            "2026-08-16T12:00:00Z",
        )
        self.assertEqual(
            worker.sample_grid(dataset, ("uo",), np.array([3.0]), np.array([4.0, 5.0])),
            [1.0, None],
        )

    def test_normalizes_surface_and_independent_times_to_compact_arrays(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            latitude = [0.0, 1.0]
            longitude = [0.0, 1.0]
            currents = xr.Dataset(
                {
                    "uo": (
                        ("time", "depth", "latitude", "longitude"),
                        np.array(
                            [
                                [[[90, 90], [90, 90]], [[1, 2], [3, 4]]],
                                [[[90, 90], [90, 90]], [[5, 6], [7, 8]]],
                            ],
                            dtype=float,
                        ),
                    ),
                    "vo": (
                        ("time", "depth", "latitude", "longitude"),
                        np.array(
                            [
                                [[[90, 90], [90, 90]], [[-1, -2], [-3, -4]]],
                                [[[90, 90], [90, 90]], [[-5, -6], [-7, -8]]],
                            ],
                            dtype=float,
                        ),
                    ),
                },
                coords={
                    "time": np.array(["2026-08-16T06:00", "2026-08-16T12:00"], dtype="datetime64[m]"),
                    "depth": [10.0, 0.5],
                    "latitude": latitude,
                    "longitude": longitude,
                },
            )
            waves = xr.Dataset(
                {
                    "VHM0": (("time", "latitude", "longitude"), [[[1, 2], [3, 4]]]),
                    "VTM10": (("time", "latitude", "longitude"), [[[6, 7], [8, 9]]]),
                    "VMDR": (("time", "latitude", "longitude"), [[[10, 20], [30, 40]]]),
                },
                coords={
                    "time": np.array(["2026-08-16T15:00"], dtype="datetime64[m]"),
                    "latitude": latitude,
                    "longitude": longitude,
                },
            )
            colour = xr.Dataset(
                {
                    "RRS443": (("time", "latitude", "longitude"), [[[0.01, 0.02], [0.03, np.nan]]]),
                    "RRS555": (("time", "latitude", "longitude"), [[[0.02, 0.03], [0.04, np.nan]]]),
                    "RRS670": (("time", "latitude", "longitude"), [[[0.001, 0.002], [0.003, np.nan]]]),
                },
                coords={
                    "time": np.array(["2026-08-15T00:00"], dtype="datetime64[m]"),
                    "latitude": latitude,
                    "longitude": longitude,
                },
            )
            files = {kind: root / f"{kind}.nc" for kind in worker.DATASETS}
            currents.to_netcdf(files["currents"])
            waves.to_netcdf(files["waves"])
            colour.to_netcdf(files["colour"])

            document = worker.normalize(
                files,
                (0.0, 0.0, 1.0, 1.0),
                1.0,
                datetime(2026, 8, 16, 16, tzinfo=timezone.utc),
                worker.DATASETS,
                {kind: 0.0 for kind in worker.DATASETS},
            )

            self.assertEqual(document["schemaVersion"], 2)
            self.assertEqual(document["grid"]["width"] * document["grid"]["height"], 4)
            self.assertEqual(document["fields"]["physics"]["currentEastMetersPerSecond"], [5, 6, 7, 8])
            self.assertEqual(document["fields"]["physics"]["waveValidAt"], "2026-08-16T15:00:00Z")
            self.assertEqual(document["fields"]["physics"]["currentValidAt"], "2026-08-16T12:00:00Z")
            self.assertEqual(document["fields"]["appearance"]["validAt"], "2026-08-15T00:00:00Z")
            self.assertIsNone(document["fields"]["appearance"]["rrs443"][-1])
            self.assertEqual(document["products"]["colour"]["missingFraction"], 0.25)


if __name__ == "__main__":
    unittest.main()
