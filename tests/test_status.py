"""Offline unit tests for the read-only Homebridge & Standby Valve status tool."""

from __future__ import annotations

import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import status


class StatusInspectorTests(unittest.TestCase):
    def test_redacts_secrets_and_extracts_child_bridges(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = Path(tmp)
            secret_password = "SUPER_SECRET_PASSWORD_DO_NOT_LEAK"
            secret_mfa = "SUPER_SECRET_2FA_COOKIE_DO_NOT_LEAK"
            secret_pin = "987654"
            config = {
                "bridge": {
                    "name": "Homebridge A1B2",
                    "username": "0E:AA:BB:CC:DD:EE",
                    "port": 51826,
                    "pin": "031-45-154",
                    "advertiser": "ciao",
                    "bind": ["Wi-Fi"],
                },
                "platforms": [
                    {"platform": "config", "name": "Config", "port": 8581, "host": "127.0.0.1", "auth": "form"},
                    {
                        "platform": "Alarmdotcom",
                        "name": "TELUS Security",
                        "username": "private_user@example.com",
                        "password": secret_password,
                        "mfaCookie": secret_mfa,
                        "pin": secret_pin,
                        "_bridge": {"username": "0E:11:22:33:44:55", "port": 53101},
                    },
                    {
                        "platform": "BraviaOSPlatform",
                        "name": "Sony Bravia TV",
                        "psk": secret_password,
                        "_bridge": {"username": "0E:11:22:33:44:66", "port": 53102},
                    },
                    {
                        "platform": "WhirlpoolLaundryPlatform",
                        "name": "Whirlpool Laundry",
                        "pairingPort": 48001,
                        "_bridge": {"username": "0E:11:22:33:44:77", "port": 54999},
                    },
                    {
                        "platform": "PelotonBikePlatform",
                        "name": "Peloton Bike",
                        "pairingPort": 48003,
                        "_bridge": {"username": "0E:11:22:33:44:88", "port": 55111},
                    },
                ],
            }
            (storage / "config.json").write_text(json.dumps(config), encoding="utf-8")
            secret_sync_token = "HBSYNC1-SUPER_SECRET_SYNC_KEY_DO_NOT_LEAK_1234567890"
            (storage / "lan-sync-key.json").write_text(
                json.dumps({"fingerprint": "A1B2C3D4", "token": secret_sync_token}),
                encoding="utf-8",
            )
            (storage / "lan-sync-state.json").write_text(
                json.dumps({"lastPeerIp": "192.168.10.20"}),
                encoding="utf-8",
            )
            wp_dir = storage / "plugin-persist" / "homebridge-whirlpool-laundry"
            wp_dir.mkdir(parents=True, exist_ok=True)
            (wp_dir / "session.enc.json").write_text('{"ciphertext":"SECRET_CIPHER"}', encoding="utf-8")
            pelo_dir = storage / "plugin-persist" / "homebridge-peloton-bike"
            pelo_dir.mkdir(parents=True, exist_ok=True)
            (pelo_dir / "session.enc.json").write_text('{"ciphertext":"SECRET_PELO"}', encoding="utf-8")
            acc_dir = storage / "accessories"
            acc_dir.mkdir(parents=True, exist_ok=True)
            (acc_dir / "cachedAccessories.0E1122334455").write_text(
                json.dumps(
                    [
                        {"context": {"name": "Outdoor Camera 1", "model": "ADC-V723", "isDoorbell": False, "cameraType": "default"}},
                        {"context": {"name": "Outdoor Camera 2", "model": "ADC-V722W", "isDoorbell": False, "cameraType": "default"}},
                        {"context": {"name": "Video Doorbell", "model": "ADC-VDB105", "isDoorbell": True, "cameraType": "default"}},
                        {"context": {"name": "Front Doorbell HD", "model": "ADC-VDB750", "isDoorbell": True, "cameraType": "default"}},
                    ]
                ),
                encoding="utf-8",
            )

            open_ports = {8581, 51825, 51826, 53101, 48002}
            report = status.build_health_report(
                storage,
                probe_ports=True,
                port_checker=lambda _host, port: port in open_ports,
            )
            rendered = status.format_report(report)
            as_json = json.dumps(status.asdict(report))

            self.assertNotIn(secret_password, rendered)
            self.assertNotIn(secret_mfa, rendered)
            self.assertNotIn(secret_pin, rendered)
            self.assertNotIn(secret_sync_token, rendered)
            self.assertNotIn("private_user@example.com", rendered)
            self.assertNotIn(secret_password, as_json)
            self.assertNotIn(secret_mfa, as_json)
            self.assertNotIn(secret_sync_token, as_json)
            self.assertIn("#A1B2C3D4", rendered)

            self.assertTrue(report.config_present)
            self.assertEqual(report.bridge_name, "Homebridge A1B2")
            self.assertEqual(report.advertiser, "ciao")
            self.assertEqual(report.bound_adapters, ["Wi-Fi"])
            self.assertTrue(report.ui_listening)
            self.assertEqual(report.ui_host, "127.0.0.1")
            self.assertEqual(report.ui_auth, "form")
            self.assertIn("localhost-only", rendered)
            self.assertIn("Whirlpool Smart Laundry", rendered)
            self.assertIn("Peloton Smart Bike", rendered)
            self.assertNotIn("SECRET_CIPHER", rendered)
            self.assertNotIn("SECRET_PELO", rendered)
            self.assertTrue(report.appliances is not None and report.appliances.whirlpool_paired)
            self.assertTrue(report.appliances is not None and report.appliances.peloton_paired)
            self.assertEqual(len(report.appliances.cameras if report.appliances else []), 4)
            self.assertIn("ADC-V723", rendered)
            self.assertIn("ADC-V722W", rendered)
            self.assertIn("ADC-VDB105", rendered)
            self.assertIn("ADC-VDB750", rendered)
            self.assertIn("Native Janus WebRTC Live Doorbell Video", rendered)
            self.assertEqual(len(report.endpoints), 5)
            self.assertTrue(report.endpoints[1].is_child_bridge)
            self.assertEqual(report.endpoints[1].port, 53101)
            self.assertTrue(report.endpoints[1].listening)
            self.assertFalse(report.endpoints[2].listening)

    def test_parses_standby_and_active_valve_transitions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = Path(tmp)
            (storage / "macbook-valve.json").write_text(
                json.dumps(
                    {
                        "lastKnownMacIp": "192.168.10.20",
                        "lastSeenAt": "2026-12-22T18:00:00.000Z",
                    }
                ),
                encoding="utf-8",
            )
            (storage / "valve.log").write_text(
                "[2026-12-22T17:00:00.000Z] [MacBook-First-Valve] Starting Windows Secondary Homebridge (MacBook Pro offline at startup)...\n"
                "[2026-12-22T18:00:01.000Z] [MacBook-First-Valve] Entered STANDBY mode - MacBook Pro (192.168.10.20) is Primary.\n",
                encoding="utf-8",
            )

            valve = status.inspect_valve(storage)
            self.assertTrue(valve.configured)
            self.assertEqual(valve.mode, "STANDBY")
            self.assertEqual(valve.last_known_mac_ip, "192.168.10.20")

            (storage / "valve.log").write_text(
                "[2026-12-22T18:00:01.000Z] [MacBook-First-Valve] Entered STANDBY mode - MacBook Pro (192.168.10.20) is Primary.\n"
                "[2026-12-22T19:00:00.000Z] [MacBook-First-Valve] Starting Windows Secondary Homebridge (MacBook Pro asleep/offline for 3 checks)...\n",
                encoding="utf-8",
            )
            self.assertEqual(status.inspect_valve(storage).mode, "ACTIVE")

    def test_resolve_sudo_home_on_macos(self) -> None:
        resolved = status.default_storage_dir(
            platform_name="darwin",
            home=Path("/var/root"),
            env={"SUDO_USER": "example-user"},
        )
        self.assertEqual(resolved.as_posix(), "/Users/example-user/.homebridge")

    def test_cli_json_mode_without_network(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with patch("sys.stdout", buf):
                rc = status.main(["--storage-dir", tmp, "--no-network", "--json"])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertFalse(payload["config_present"])
            self.assertIsNone(payload["ui_listening"])


if __name__ == "__main__":
    unittest.main()
