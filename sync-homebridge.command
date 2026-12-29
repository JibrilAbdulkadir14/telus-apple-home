#!/usr/bin/env bash
set -euo pipefail
umask 077
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PAIR_TOKEN=""
PEER_IP=""
SHOW_TOKEN="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pair)
      PAIR_TOKEN="${2:-}"
      if [[ -z "$PAIR_TOKEN" ]]; then
        echo "Error: Pass an HBSYNC1-... token after --pair." >&2
        exit 1
      fi
      shift 2
      ;;
    --peer)
      PEER_IP="${2:-}"
      if [[ -z "$PEER_IP" ]]; then
        echo "Error: Pass a peer LAN IPv4 address after --peer." >&2
        exit 1
      fi
      shift 2
      ;;
    --show-token)
      SHOW_TOKEN="1"
      shift
      ;;
    *)
      echo "Usage: bash ./sync-homebridge.command [--pair HBSYNC1-...] [--peer 192.168.x.x] [--show-token]" >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: sync-homebridge.command is for macOS. On Windows, run: powershell -File .\\sync-homebridge.ps1" >&2
  exit 1
fi

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  echo "-> Node.js not found yet; running start-mac.command first..."
  bash "$SCRIPT_DIR/start-mac.command"
fi

TARGET_USER="${SUDO_USER:-$USER}"
if [[ "$HOME" == "/var/root" && -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
  USER_HOME="/Users/$SUDO_USER"
else
  USER_HOME="$HOME"
fi
STORAGE_DIR="$USER_HOME/.homebridge"
mkdir -p "$STORAGE_DIR"
chmod 700 "$STORAGE_DIR" 2>/dev/null || true

cp "$SCRIPT_DIR/lan-sync.cjs" "$STORAGE_DIR/lan-sync.cjs"
cp "$SCRIPT_DIR/mac-sync-daemon.cjs" "$STORAGE_DIR/mac-sync-daemon.cjs"
chmod 600 "$STORAGE_DIR/lan-sync.cjs" "$STORAGE_DIR/mac-sync-daemon.cjs" 2>/dev/null || true

# Ensure macOS launchd background daemon for Encrypted LAN Sync is installed & running
SYNC_PLIST="/Library/LaunchDaemons/com.homebridge.lansync.plist"
NODE_BIN="$(command -v node)"
if [[ ! -f "$SYNC_PLIST" ]] || ! curl -fsS "http://127.0.0.1:48002/api/status" >/dev/null 2>&1; then
  echo "-> Ensuring macOS Encrypted LAN Sync background daemon is active..."
  sudo tee "$SYNC_PLIST" >/dev/null <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.homebridge.lansync</string>
  <key>UserName</key>
  <string>$TARGET_USER</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$STORAGE_DIR/mac-sync-daemon.cjs</string>
    <string>$STORAGE_DIR</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$STORAGE_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$STORAGE_DIR/lan-sync.log</string>
  <key>StandardErrorPath</key>
  <string>$STORAGE_DIR/lan-sync.log</string>
</dict>
</plist>
EOF
  sudo chown root:wheel "$SYNC_PLIST"
  sudo chmod 644 "$SYNC_PLIST"
  sudo launchctl unload "$SYNC_PLIST" >/dev/null 2>&1 || true
  sudo launchctl load -w "$SYNC_PLIST" >/dev/null 2>&1 || true
  for _ in {1..15}; do
    if curl -fsS "http://127.0.0.1:48002/api/status" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
fi

STORAGE_DIR="$STORAGE_DIR" PAIR_TOKEN="$PAIR_TOKEN" PEER_IP="$PEER_IP" SHOW_TOKEN="$SHOW_TOKEN" node -e '
const http = require("node:http");
const path = require("node:path");
const { LanSyncNode } = require(path.join(process.env.STORAGE_DIR, "lan-sync.cjs"));

function callPortal(method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const raw = bodyObj ? JSON.stringify(bodyObj) : "";
    const req = http.request({
      host: "127.0.0.1",
      port: 48002,
      path: urlPath,
      method,
      timeout: 20000,
      headers: {
        Host: "localhost:48002",
        Origin: "http://localhost:48002",
        ...(raw ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) } : {})
      }
    }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", c => { data += c; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { reject(new Error(data || `HTTP ${res.statusCode}`)); }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Local sync daemon timeout")); });
    if (raw) req.write(raw);
    req.end();
  });
}

(async () => {
  const pairToken = process.env.PAIR_TOKEN || "";
  const peerIp = process.env.PEER_IP || null;
  const showToken = process.env.SHOW_TOKEN === "1";

  let res;
  if (pairToken) {
    res = await callPortal("POST", "/api/pair", { token: pairToken, peerIp });
    if (!res.body?.ok) {
      console.error("Pairing error:", res.body?.error || "Unknown error");
      process.exit(1);
    }
  } else {
    res = await callPortal("POST", "/api/sync-now", { peerIp });
  }

  const st = res.body?.status || (await callPortal("GET", "/api/status")).body;
  const sync = res.body?.sync || {};
  console.log("==================================================================");
  console.log("  MacBook <-> Windows Encrypted Homebridge Sync (MacBook Primary) ");
  console.log("==================================================================");
  console.log(`  Key Fingerprint   : #${st.keyFingerprint}`);
  if (sync.ok) {
    console.log(`  Sync Status       : SYNCED with ${sync.peerRole} (${sync.peerIp})`);
    console.log(`  Pulled to MacBook : ${sync.appliedLocally.length} file(s)`);
    console.log(`  Pushed to Windows : ${sync.pushedToPeer.length} file(s)`);
  } else {
    console.log(`  Sync Status       : ${sync.error || sync.reason || "Waiting for Windows peer on Wi-Fi"}`);
  }
  console.log(`  Dyson Smart Home  : ${st.dysonCount} device(s) configured`);
  console.log(`  Whirlpool Laundry : ${st.whirlpoolPaired ? "PAIRED (AES-256-GCM Vault)" : "Ready to pair at http://localhost:48001/pair"}`);
  console.log(`  Peloton Bike      : ${st.pelotonPaired ? "PAIRED (AES-256-GCM Vault)" : "Ready to pair at http://localhost:48003/pair"}`);
  for (const tv of (st.sonyTvs || [])) {
    const flags = [tv.functionsAccessory ? "Functions ON" : "Functions off", tv.muteSwitch ? "Mute ON" : "Mute off"].join(", ");
    console.log(`  Sony Bravia TV    : ${tv.name} (${tv.ip}) [${flags}]`);
  }
  if (showToken || (!sync.ok && String(sync.error || "").includes("mismatch"))) {
    const helper = new LanSyncNode({ storageDir: process.env.STORAGE_DIR, role: "macbook", enableWatcher: false, enableDiscovery: false });
    const tok = helper.getPairingToken();
    console.log("");
    console.log("  One-Time Windows Pairing Command (run once in PowerShell on Windows):");
    console.log(`    powershell -File "$env:USERPROFILE\\telus-apple-home\\sync-homebridge.ps1" -Pair "${tok}"`);
  }
  console.log("==================================================================");
})().catch(err => {
  console.error("Sync command error:", err.message || err);
  process.exit(1);
});
'
