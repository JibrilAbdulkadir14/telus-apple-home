#!/usr/bin/env python3
"""One-command master installer for TELUS SmartHome, Live Cameras & Smart Appliances in Apple Home.

Automatically detects macOS, Windows, or Linux/NAS Docker and installs/configures
EVERYTHING in a single command:
  1. Node.js 24 LTS (SHA-256 verified if missing) + Homebridge + Homebridge UI
  2. TELUS / Alarm.com Security + Local Qolsys IQ Panel
  3. Native Zero-Disk TELUS Live Camera & Doorbell Streaming (werift + FFmpeg)
  4. Sony Bravia TVs (Wi-Fi auto-discovery + IRCC/HDMI-CEC Remote Function & Mute tiles)
  5. Dyson Smart Home Child Bridge (1-click OTP + local MQTT IP auto-discovery)
  6. Whirlpool / Maytag Smart Washer & Dryer Child Bridge (AES-256-GCM vault)
  7. Peloton Smart Bike Child Bridge (Auth0 PKCE + AES-256-GCM vault + Dyson cooldown)
  8. Encrypted Bidirectional Sync (X25519 + AES-256-GCM) + MacBook/Windows Standby Valve
  9. Strict 127.0.0.1 localhost web hardening, firewall rules, and reboot auto-start

Generic public installer: never contains or transmits personal credentials, tokens, or IPs.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import re
import subprocess
import sys
from typing import Sequence
import webbrowser

import status


PORTAL_LINKS: tuple[tuple[str, str, str], ...] = (
    (
        "Homebridge Dashboard & TELUS Login",
        "http://localhost:8581",
        "Sign in locally, enter TELUS/Alarm.com login, and scan Child Bridge QR codes into Apple Home.",
    ),
    (
        "Sony Bravia TV Pairing",
        "http://localhost:8999/pair",
        "Enter the 4-digit PIN shown on your Sony TV screen (:8998/pair for TV #2).",
    ),
    (
        "Dyson Smart Home Pairing",
        "http://localhost:48000/pair",
        "Request 6-digit MyDyson OTP + auto-discover your Dyson's local Wi-Fi IP.",
    ),
    (
        "Whirlpool / Maytag Washer & Dryer",
        "http://localhost:48001/pair",
        "Sign in once to encrypt credentials locally and discover smart washers & dryers.",
    ),
    (
        "Peloton Smart Bike Pairing",
        "http://localhost:48003/pair",
        "Sign in with Peloton email/password (or SSO token) to enable active ride & Dyson cooldown sensors.",
    ),
    (
        "MacBook Pro & Windows PC Tiles",
        "http://localhost:48004/pair",
        "Auto-discovered Awake/Asleep tiles, Occupancy Sensors, Wake-on-LAN & Lock/Sleep controls.",
    ),
    (
        "Encrypted MacBook <-> Windows <-> NAS Sync",
        "http://localhost:48002/pair",
        "View or pair your 256-bit HBSYNC1-... key so new devices map across machines automatically.",
    ),
)

HBSYNC_TOKEN_RE = re.compile(r"^HBSYNC1-[A-Za-z0-9_-]{40,80}$")


@dataclass(frozen=True)
class SetupStep:
    description: str
    argv: list[str]


def validate_sync_token(token: str | None) -> str | None:
    if token is None:
        return None
    cleaned = token.strip()
    if not cleaned:
        return None
    if not HBSYNC_TOKEN_RE.fullmatch(cleaned):
        raise ValueError(
            "Invalid sync token format. Expected 'HBSYNC1-<token>' printed by sync-homebridge (--show-token / -ShowToken)."
        )
    return cleaned


def build_execution_plan(
    repo_dir: Path,
    platform_name: str = sys.platform,
    *,
    enable_sony_buttons: bool = True,
    pair_sync_token: str | None = None,
    with_scrypted_cameras: bool = False,
) -> list[SetupStep]:
    verified_token = validate_sync_token(pair_sync_token)
    steps: list[SetupStep] = []

    if platform_name == "darwin":
        steps.append(
            SetupStep(
                description="Install & configure Homebridge, TELUS, Live Cameras, Sony, Dyson, Whirlpool, Peloton & LAN Sync (macOS)",
                argv=["bash", str(repo_dir / "start-mac.command")],
            )
        )
        if enable_sony_buttons:
            steps.append(
                SetupStep(
                    description="Enable Sony Bravia Individual Navigation, Volume, Mute & Playback tiles in Apple Home",
                    argv=["bash", str(repo_dir / "sony-buttons-mac.command")],
                )
            )
        if verified_token:
            steps.append(
                SetupStep(
                    description="Pair & run Encrypted Bidirectional LAN Sync",
                    argv=["bash", str(repo_dir / "sync-homebridge.command"), "--pair", verified_token],
                )
            )
        return steps

    if platform_name == "win32":
        ps_base = ["powershell", "-ExecutionPolicy", "Bypass", "-File"]
        steps.append(
            SetupStep(
                description="Install & configure Homebridge, TELUS, Live Cameras, Sony, Dyson, Whirlpool, Peloton, Standby Valve & LAN Sync (Windows)",
                argv=[*ps_base, str(repo_dir / "start-windows.ps1")],
            )
        )
        if enable_sony_buttons:
            steps.append(
                SetupStep(
                    description="Enable Sony Bravia Individual Navigation, Volume, Mute & Playback tiles in Apple Home",
                    argv=[*ps_base, str(repo_dir / "sony-buttons-windows.ps1")],
                )
            )
        if verified_token:
            steps.append(
                SetupStep(
                    description="Pair & run Encrypted Bidirectional LAN Sync",
                    argv=[*ps_base, str(repo_dir / "sync-homebridge.ps1"), "-Pair", verified_token],
                )
            )
        return steps

    # Linux / Always-On 24/7 NAS Docker deployment
    compose_cmd = ["docker", "compose"]
    if with_scrypted_cameras:
        compose_cmd.extend(["--profile", "cameras"])
    compose_cmd.extend(["up", "-d"])
    steps.append(
        SetupStep(
            description="Launch 24/7 Always-On NAS Docker Stack (Homebridge + automatic plugin/camera bootstrap)",
            argv=compose_cmd,
        )
    )
    if verified_token:
        steps.append(
            SetupStep(
                description="Pair NAS container & pull all devices/vaults over Encrypted LAN Sync",
                argv=[
                    "docker",
                    "exec",
                    "homebridge-telus",
                    "node",
                    "/homebridge/lan-sync.cjs",
                    "--storage",
                    "/homebridge",
                    "--role",
                    "nas",
                    "--pair",
                    verified_token,
                ],
            )
        )
        steps.append(
            SetupStep(
                description="Restart NAS Homebridge container with synced configuration",
                argv=["docker", "restart", "homebridge-telus"],
            )
        )
    return steps


def format_post_install_guide() -> str:
    lines = [
        "",
        "=" * 68,
        "  ALL PLUGINS, LIVE CAMERAS & CHILD BRIDGES INSTALLED AUTOMATICALLY",
        "=" * 68,
        "Sign into your own accounts on these localhost-only (127.0.0.1) pages:",
    ]
    for title, url, detail in PORTAL_LINKS:
        lines.append(f"  * {title}: {url}")
        lines.append(f"      {detail}")
    lines.extend(
        [
            "",
            "Tip: Once you pair your devices on ONE computer, you never have to",
            "re-enter them on your second computer or NAS — just link once with:",
            '  python3 setup_all.py --pair-sync "HBSYNC1-..."',
            "=" * 68,
        ]
    )
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="One-command cross-platform installer for TELUS, Live Cameras, Sony TVs, Dyson, Whirlpool & Peloton in Apple Home."
    )
    parser.add_argument(
        "--no-sony-buttons",
        action="store_true",
        help="Skip enabling individual Sony Bravia navigation/playback/mute tiles.",
    )
    parser.add_argument(
        "--pair-sync",
        metavar="HBSYNC1_TOKEN",
        default=None,
        help="Optional HBSYNC1-... token to pair & sync devices from another MacBook/Windows/NAS in the same run.",
    )
    parser.add_argument(
        "--with-scrypted",
        action="store_true",
        help="On Linux/NAS Docker, also start the optional Scrypted camera container (--profile cameras).",
    )
    parser.add_argument(
        "--open-portals",
        action="store_true",
        help="Open all localhost pairing portals (127.0.0.1) in your browser after setup.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the exact steps that will run on this OS without executing them.",
    )
    args = parser.parse_args(argv)

    repo_dir = Path(__file__).resolve().parent
    try:
        plan = build_execution_plan(
            repo_dir,
            sys.platform,
            enable_sony_buttons=not args.no_sony_buttons,
            pair_sync_token=args.pair_sync,
            with_scrypted_cameras=args.with_scrypted,
        )
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    print("TELUS + Live Cameras + Smart Appliances -> Apple Home (All-In-One Setup)")
    print("=" * 72)
    for idx, step in enumerate(plan, start=1):
        redacted_argv = [
            "HBSYNC1-<redacted>" if item.startswith("HBSYNC1-") else item
            for item in step.argv
        ]
        print(f"[{idx}/{len(plan)}] {step.description}")
        if args.dry_run:
            print(f"      Command: {' '.join(redacted_argv)}")
            continue
        completed = subprocess.run(step.argv, cwd=str(repo_dir), check=False)
        if completed.returncode != 0:
            print(
                f"\nStep {idx} exited with code {completed.returncode}.",
                file=sys.stderr,
            )
            return completed.returncode

    if not args.dry_run:
        print("")
        report = status.build_health_report(status.default_storage_dir(), probe_ports=True)
        print(status.format_report(report))
        if args.open_portals:
            for _title, url, _detail in PORTAL_LINKS:
                webbrowser.open(url)

    print(format_post_install_guide())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
