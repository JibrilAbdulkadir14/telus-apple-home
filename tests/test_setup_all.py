"""Offline unit tests for the cross-platform all-in-one setup_all.py installer."""

from __future__ import annotations

import io
from pathlib import Path
import unittest
from unittest.mock import patch

import setup_all


SAMPLE_SYNC_TOKEN = "HBSYNC1-" + ("A" * 48)


class SetupAllPlanTests(unittest.TestCase):
    def test_macos_plan_includes_installer_sony_buttons_and_optional_sync(self) -> None:
        repo = Path("/opt/telus-apple-home")
        plan = setup_all.build_execution_plan(
            repo,
            "darwin",
            enable_sony_buttons=True,
            pair_sync_token=SAMPLE_SYNC_TOKEN,
        )
        self.assertEqual(len(plan), 3)
        self.assertIn("start-mac.command", plan[0].argv[1])
        self.assertIn("sony-buttons-mac.command", plan[1].argv[1])
        self.assertEqual(plan[2].argv[-2:], ["--pair", SAMPLE_SYNC_TOKEN])

    def test_windows_plan_supports_skipping_sony_buttons(self) -> None:
        repo = Path("C:/telus-apple-home")
        plan = setup_all.build_execution_plan(
            repo,
            "win32",
            enable_sony_buttons=False,
            pair_sync_token=None,
        )
        self.assertEqual(len(plan), 1)
        self.assertTrue(plan[0].argv[-1].endswith("start-windows.ps1"))

    def test_linux_nas_plan_runs_docker_compose_and_optional_sync(self) -> None:
        repo = Path("/volume1/docker/telus-apple-home")
        plan = setup_all.build_execution_plan(
            repo,
            "linux",
            with_scrypted_cameras=True,
            pair_sync_token=SAMPLE_SYNC_TOKEN,
        )
        self.assertEqual(len(plan), 3)
        self.assertEqual(plan[0].argv, ["docker", "compose", "--profile", "cameras", "up", "-d"])
        self.assertEqual(plan[1].argv[:3], ["docker", "exec", "homebridge-telus"])
        self.assertEqual(plan[2].argv, ["docker", "restart", "homebridge-telus"])

    def test_rejects_malformed_sync_tokens_and_redacts_dry_run_output(self) -> None:
        with self.assertRaises(ValueError):
            setup_all.validate_sync_token("not-a-valid-token")

        stdout_buf = io.StringIO()
        with patch("sys.stdout", stdout_buf):
            rc = setup_all.main(["--dry-run", "--pair-sync", SAMPLE_SYNC_TOKEN])
        self.assertEqual(rc, 0)
        rendered = stdout_buf.getvalue()
        self.assertNotIn(SAMPLE_SYNC_TOKEN, rendered)
        self.assertIn("HBSYNC1-<redacted>", rendered)
        self.assertIn("http://localhost:48001/pair", rendered)
        self.assertIn("http://localhost:48003/pair", rendered)


if __name__ == "__main__":
    unittest.main()
