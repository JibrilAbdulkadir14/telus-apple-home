#!/usr/bin/env python3
"""Read-only Homebridge, Camera, Smart Appliance & Standby Valve health inspector.

Inspects a local ~/.homebridge directory (without reading or printing any
passwords, PINs, cookies, or pairing secrets) and optionally checks whether
the local Homebridge UI and HomeKit Child Bridge ports are listening.
"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass, field
import json
import os
from pathlib import Path
import re
import socket
import sys
from typing import Any, Callable, Sequence


KNOWN_PLATFORMS: dict[str, str] = {
    "Alarmdotcom": "TELUS / Alarm.com",
    "QolsysPanel": "Qolsys IQ Local Panel",
    "BraviaPlatform": "Sony Bravia TV",
    "BraviaOSPlatform": "Sony Bravia TV",
    "DysonPureCoolPlatform": "Dyson Smart Home",
    "WhirlpoolLaundryPlatform": "Whirlpool Smart Laundry",
    "PelotonBikePlatform": "Peloton Smart Bike",
    "ComputerControlPlatform": "MacBook & Windows Computers",
    "config": "Homebridge UI",
}

VALVE_MODE_RE = re.compile(
    r"\[(?P<ts>[^\]]+)\]\s+\[MacBook-First-Valve\]\s+(?P<msg>.+)"
)


@dataclass(frozen=True)
class BridgeEndpoint:
    label: str
    platform: str
    port: int | None
    is_child_bridge: bool
    listening: bool | None = None


@dataclass(frozen=True)
class CameraSummary:
    name: str
    model: str
    is_doorbell: bool
    offline: bool
    stream_tier: str


@dataclass(frozen=True)
class ApplianceStatus:
    dyson_count: int
    sony_tv_count: int
    whirlpool_paired: bool
    peloton_paired: bool
    cameras: list[CameraSummary] = field(default_factory=list)


@dataclass(frozen=True)
class ValveSummary:
    configured: bool
    mode: str
    last_known_mac_ip: str | None
    last_seen_at: str | None
    last_log_timestamp: str | None
    last_log_event: str | None


@dataclass(frozen=True)
class LanSyncSummary:
    configured: bool
    key_fingerprint: str | None
    last_peer_ip: str | None
    sync_port_listening: bool | None
    portal_listening: bool | None


@dataclass(frozen=True)
class HealthReport:
    storage_dir: str
    config_present: bool
    bridge_name: str | None
    advertiser: str | None
    bound_adapters: list[str]
    ui_port: int
    ui_host: str
    ui_auth: str
    ui_listening: bool | None
    endpoints: list[BridgeEndpoint]
    valve: ValveSummary
    lan_sync: LanSyncSummary | None = None
    appliances: ApplianceStatus | None = None


def default_storage_dir(
    platform_name: str = sys.platform,
    home: Path | None = None,
    env: dict[str, str] | None = None,
) -> Path:
    environment = env if env is not None else dict(os.environ)
    override = environment.get("UIX_STORAGE_PATH", "").strip()
    if override:
        return Path(override).expanduser()
    resolved_home = home if home is not None else Path.home()
    sudo_user = environment.get("SUDO_USER", "").strip()
    if (
        platform_name == "darwin"
        and resolved_home.as_posix() == "/var/root"
        and sudo_user
        and sudo_user != "root"
        and re.fullmatch(r"[A-Za-z0-9._-]+", sudo_user)
    ):
        return Path("/Users") / sudo_user / ".homebridge"
    return resolved_home / ".homebridge"


def check_tcp_port(host: str, port: int, timeout: float = 0.35) -> bool:
    if not (1 <= int(port) <= 65535):
        return False
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def _safe_load_json(path: Path) -> Any:
    if not path.is_file():
        return None
    try:
        raw = path.read_text(encoding="utf-8-sig")
        return json.loads(raw)
    except (OSError, ValueError):
        return None


def classify_camera_stream_tier(model: str, is_doorbell: bool) -> str:
    upper = model.upper()
    if "VDB105" in upper or "SKYBELL" in upper:
        return "Doorbell Chime + Snapshot Popup (WebRTC locked by SkyBell firmware; swap to ADC-VDB750 for live video)"
    if is_doorbell or "VDB750" in upper or "VDB770" in upper:
        return "Native Janus WebRTC Live Doorbell Video + Chime (RAM-only, 0 disk writes)"
    if "V722" in upper:
        return "Cloud Janus WebRTC + WebSocket Proxy & Snapshot Fallback"
    return "Native Janus WebRTC Live Video (RAM-only, 0 disk writes)"


def inspect_appliances(storage_dir: Path, config: dict[str, Any] | None) -> ApplianceStatus:
    dyson_count = 0
    sony_tv_count = 0
    if isinstance(config, dict):
        platforms = config.get("platforms")
        if isinstance(platforms, list):
            for entry in platforms:
                if not isinstance(entry, dict):
                    continue
                plat = str(entry.get("platform") or "").strip()
                if plat == "DysonPureCoolPlatform" and isinstance(entry.get("devices"), list):
                    dyson_count += len(entry["devices"])
                elif plat in ("BraviaPlatform", "BraviaOSPlatform") and isinstance(entry.get("tvs"), list):
                    sony_tv_count += len(entry["tvs"])

    whirlpool_vault = storage_dir / "plugin-persist" / "homebridge-whirlpool-laundry" / "session.enc.json"
    peloton_vault = storage_dir / "plugin-persist" / "homebridge-peloton-bike" / "session.enc.json"

    cameras: list[CameraSummary] = []
    seen_cam_keys: set[tuple[str, str]] = set()
    acc_dir = storage_dir / "accessories"
    if acc_dir.is_dir():
        try:
            cache_files = sorted(acc_dir.glob("cachedAccessories*"))
        except OSError:
            cache_files = []
        for cf in cache_files:
            loaded = _safe_load_json(cf)
            if not isinstance(loaded, list):
                continue
            for item in loaded:
                if not isinstance(item, dict):
                    continue
                ctx = item.get("context")
                if not isinstance(ctx, dict):
                    continue
                if "cameraType" not in ctx and "isDoorbell" not in ctx:
                    continue
                name = str(ctx.get("name") or item.get("displayName") or "TELUS Camera").strip()
                model = str(ctx.get("model") or "Camera").strip()
                key = (name, model)
                if key in seen_cam_keys:
                    continue
                seen_cam_keys.add(key)
                is_doorbell = bool(ctx.get("isDoorbell"))
                offline = bool(ctx.get("isNotCommunicating"))
                cameras.append(
                    CameraSummary(
                        name=name,
                        model=model,
                        is_doorbell=is_doorbell,
                        offline=offline,
                        stream_tier=classify_camera_stream_tier(model, is_doorbell),
                    )
                )

    return ApplianceStatus(
        dyson_count=dyson_count,
        sony_tv_count=sony_tv_count,
        whirlpool_paired=whirlpool_vault.is_file(),
        peloton_paired=peloton_vault.is_file(),
        cameras=cameras,
    )


def parse_valve_mode(valve_log_tail: str) -> tuple[str, str | None, str | None]:
    mode = "UNKNOWN"
    last_ts: str | None = None
    last_msg: str | None = None
    for line in valve_log_tail.splitlines():
        match = VALVE_MODE_RE.search(line.strip())
        if not match:
            continue
        last_ts = match.group("ts")
        last_msg = match.group("msg")
        lowered = last_msg.lower()
        if "entered standby mode" in lowered:
            mode = "STANDBY"
        elif "starting windows secondary homebridge" in lowered or "registered windows native os mdns" in lowered:
            mode = "ACTIVE"
        elif "stopping windows secondary homebridge" in lowered:
            mode = "STANDBY"
    return mode, last_ts, last_msg


def inspect_valve(storage_dir: Path) -> ValveSummary:
    valve_json_path = storage_dir / "macbook-valve.json"
    valve_log_path = storage_dir / "valve.log"
    valve_script_path = storage_dir / "windows-standby-valve.cjs"

    raw_meta = _safe_load_json(valve_json_path)
    meta = raw_meta if isinstance(raw_meta, dict) else {}
    configured = (
        valve_json_path.is_file()
        or valve_log_path.is_file()
        or valve_script_path.is_file()
    )

    tail = ""
    if valve_log_path.is_file():
        try:
            with valve_log_path.open("rb") as fh:
                fh.seek(0, os.SEEK_END)
                size = fh.tell()
                fh.seek(max(0, size - 16384), os.SEEK_SET)
                tail = fh.read().decode("utf-8", errors="replace")
        except OSError:
            tail = ""

    mode, last_ts, last_msg = parse_valve_mode(tail) if tail else ("UNCONFIGURED" if not configured else "IDLE", None, None)
    mac_ip = meta.get("lastKnownMacIp")
    last_seen = meta.get("lastSeenAt")
    return ValveSummary(
        configured=configured,
        mode=mode,
        last_known_mac_ip=str(mac_ip) if isinstance(mac_ip, str) and mac_ip else None,
        last_seen_at=str(last_seen) if isinstance(last_seen, str) and last_seen else None,
        last_log_timestamp=last_ts,
        last_log_event=last_msg,
    )


def inspect_lan_sync(
    storage_dir: Path,
    *,
    probe_ports: bool = True,
    port_checker: Callable[[str, int], bool] = check_tcp_port,
) -> LanSyncSummary:
    raw_key = _safe_load_json(storage_dir / "lan-sync-key.json")
    raw_state = _safe_load_json(storage_dir / "lan-sync-state.json")
    key_meta = raw_key if isinstance(raw_key, dict) else {}
    state_meta = raw_state if isinstance(raw_state, dict) else {}
    script_present = (storage_dir / "lan-sync.cjs").is_file()
    fp = key_meta.get("fingerprint")
    last_peer = state_meta.get("lastPeerIp")
    configured = bool(script_present or fp)
    return LanSyncSummary(
        configured=configured,
        key_fingerprint=str(fp) if isinstance(fp, str) and fp else None,
        last_peer_ip=str(last_peer) if isinstance(last_peer, str) and last_peer else None,
        sync_port_listening=port_checker("127.0.0.1", 51825) if probe_ports else None,
        portal_listening=port_checker("127.0.0.1", 48002) if probe_ports else None,
    )


def build_health_report(
    storage_dir: Path,
    *,
    probe_ports: bool = True,
    port_checker: Callable[[str, int], bool] = check_tcp_port,
) -> HealthReport:
    raw_cfg = _safe_load_json(storage_dir / "config.json")
    config = raw_cfg if isinstance(raw_cfg, dict) else None
    ui_port = 8581
    ui_host = "0.0.0.0"
    ui_auth = "form"
    endpoints: list[BridgeEndpoint] = []
    bridge_name: str | None = None
    advertiser: str | None = None
    bound_adapters: list[str] = []

    if config is not None:
        bridge = config.get("bridge")
        if isinstance(bridge, dict):
            raw_name = bridge.get("name")
            bridge_name = str(raw_name) if isinstance(raw_name, str) else None
            raw_adv = bridge.get("advertiser")
            advertiser = str(raw_adv) if isinstance(raw_adv, str) else None
            raw_bind = bridge.get("bind")
            if isinstance(raw_bind, list):
                bound_adapters = [str(item) for item in raw_bind if isinstance(item, str)]
            elif isinstance(raw_bind, str) and raw_bind:
                bound_adapters = [raw_bind]
            main_port = bridge.get("port")
            port_num = int(main_port) if isinstance(main_port, int) else None
            endpoints.append(
                BridgeEndpoint(
                    label=bridge_name or "Main Homebridge",
                    platform="Homebridge",
                    port=port_num,
                    is_child_bridge=False,
                    listening=port_checker("127.0.0.1", port_num) if (probe_ports and port_num) else None,
                )
            )

        platforms = config.get("platforms")
        if isinstance(platforms, list):
            for entry in platforms:
                if not isinstance(entry, dict):
                    continue
                plat_id = str(entry.get("platform") or "").strip()
                if not plat_id:
                    continue
                if plat_id == "config":
                    raw_ui_port = entry.get("port")
                    if isinstance(raw_ui_port, int):
                        ui_port = raw_ui_port
                    raw_ui_host = entry.get("host")
                    if isinstance(raw_ui_host, str) and raw_ui_host.strip():
                        ui_host = raw_ui_host.strip()
                    raw_ui_auth = entry.get("auth")
                    if isinstance(raw_ui_auth, str) and raw_ui_auth.strip():
                        ui_auth = raw_ui_auth.strip()
                    continue
                label = str(entry.get("name") or KNOWN_PLATFORMS.get(plat_id, plat_id))
                child_bridge = entry.get("_bridge")
                if isinstance(child_bridge, dict):
                    cport = child_bridge.get("port")
                    cport_num = int(cport) if isinstance(cport, int) else None
                    endpoints.append(
                        BridgeEndpoint(
                            label=label,
                            platform=KNOWN_PLATFORMS.get(plat_id, plat_id),
                            port=cport_num,
                            is_child_bridge=True,
                            listening=port_checker("127.0.0.1", cport_num)
                            if (probe_ports and cport_num)
                            else None,
                        )
                    )
                else:
                    endpoints.append(
                        BridgeEndpoint(
                            label=label,
                            platform=KNOWN_PLATFORMS.get(plat_id, plat_id),
                            port=None,
                            is_child_bridge=False,
                            listening=None,
                        )
                    )

    ui_listening = port_checker("127.0.0.1", ui_port) if probe_ports else None
    valve = inspect_valve(storage_dir)
    lan_sync = inspect_lan_sync(storage_dir, probe_ports=probe_ports, port_checker=port_checker)
    appliances = inspect_appliances(storage_dir, config)

    return HealthReport(
        storage_dir=str(storage_dir),
        config_present=config is not None,
        bridge_name=bridge_name,
        advertiser=advertiser,
        bound_adapters=bound_adapters,
        ui_port=ui_port,
        ui_host=ui_host,
        ui_auth=ui_auth,
        ui_listening=ui_listening,
        endpoints=endpoints,
        valve=valve,
        lan_sync=lan_sync,
        appliances=appliances,
    )


def format_report(report: HealthReport) -> str:
    lines = [
        "TELUS -> Apple Home (Homebridge Status)",
        "=" * 42,
        f"Storage directory : {report.storage_dir}",
        f"Config present    : {'yes' if report.config_present else 'no'}",
    ]
    if report.config_present:
        lines.append(f"Main bridge       : {report.bridge_name or 'Unnamed'}")
        lines.append(f"mDNS advertiser   : {report.advertiser or 'default'}")
        adapters = ", ".join(report.bound_adapters) if report.bound_adapters else "all interfaces"
        lines.append(f"Bound adapter(s)  : {adapters}")

    ui_state = (
        "unchecked"
        if report.ui_listening is None
        else ("LISTENING" if report.ui_listening else "not listening")
    )
    lock_note = "localhost-only" if report.ui_host in ("127.0.0.1", "localhost", "::1") else f"bound to {report.ui_host}"
    lines.append(f"Homebridge UI     : http://localhost:{report.ui_port} ({ui_state}, {lock_note}, auth={report.ui_auth})")

    if report.endpoints:
        lines.append("")
        lines.append("Configured Bridges & Platforms:")
        for ep in report.endpoints:
            kind = "Child Bridge" if ep.is_child_bridge else "Bridge/Plugin"
            port_text = f":{ep.port}" if ep.port else " (shared)"
            state = (
                ""
                if ep.listening is None
                else f" [{'LIVE' if ep.listening else 'offline/standby'}]"
            )
            lines.append(f"  - {ep.label} ({ep.platform}, {kind}{port_text}){state}")

    if report.appliances:
        app = report.appliances
        lines.append("")
        lines.append("Smart Appliances & Cameras:")
        lines.append(f"  - Sony Bravia TVs   : {app.sony_tv_count} configured")
        lines.append(f"  - Dyson Purifiers   : {app.dyson_count} configured")
        lines.append(f"  - Whirlpool Laundry : {'paired (AES-256-GCM vault)' if app.whirlpool_paired else 'ready at http://localhost:48001/pair'}")
        lines.append(f"  - Peloton Smart Bike: {'paired (AES-256-GCM vault)' if app.peloton_paired else 'ready at http://localhost:48003/pair'}")
        for cam in app.cameras:
            health = " [OFFLINE in TELUS]" if cam.offline else ""
            lines.append(f"  - Camera: {cam.name} ({cam.model}) -> {cam.stream_tier}{health}")

    if report.valve.configured:
        lines.append("")
        lines.append("MacBook-First Standby Valve:")
        lines.append(f"  - Last recorded mode : {report.valve.mode}")
        if report.valve.last_known_mac_ip:
            lines.append(f"  - Primary MacBook IP : {report.valve.last_known_mac_ip}")
        if report.valve.last_seen_at:
            lines.append(f"  - MacBook last seen  : {report.valve.last_seen_at}")
        if report.valve.last_log_event:
            lines.append(f"  - Latest valve event : {report.valve.last_log_event}")

    if report.lan_sync and report.lan_sync.configured:
        lines.append("")
        lines.append("Encrypted Bidirectional LAN Sync:")
        if report.lan_sync.key_fingerprint:
            lines.append(f"  - Key fingerprint    : #{report.lan_sync.key_fingerprint}")
        if report.lan_sync.last_peer_ip:
            lines.append(f"  - Last synced peer   : {report.lan_sync.last_peer_ip}")
        if report.lan_sync.sync_port_listening is not None:
            sync_state = "LIVE" if report.lan_sync.sync_port_listening else "offline"
            portal_state = "LIVE" if report.lan_sync.portal_listening else "offline"
            lines.append(f"  - Sync transport     : TCP :51825 [{sync_state}] | Local UI http://localhost:48002/pair [{portal_state}]")

    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only Homebridge and MacBook-First Standby Valve status checker."
    )
    parser.add_argument(
        "--storage-dir",
        type=Path,
        default=None,
        help="Path to Homebridge storage directory (defaults to ~/.homebridge).",
    )
    parser.add_argument(
        "--no-network",
        action="store_true",
        help="Skip local localhost TCP port checks.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print machine-readable JSON output (secrets remain excluded).",
    )
    args = parser.parse_args(argv)

    storage = args.storage_dir.expanduser() if args.storage_dir else default_storage_dir()
    report = build_health_report(storage, probe_ports=not args.no_network)
    if args.json:
        print(json.dumps(asdict(report), indent=2))
    else:
        print(format_report(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
