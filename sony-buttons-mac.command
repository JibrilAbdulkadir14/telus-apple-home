#!/usr/bin/env bash
set -euo pipefail

MODE="enable"
if [[ "${1:-}" == "--disable" ]]; then
  MODE="disable"
elif [[ -n "${1:-}" ]]; then
  echo "Usage: $0 [--disable]"
  exit 1
fi

echo "=================================================================="
echo "  Sony Bravia TV — Individual Apple Home Buttons (macOS Setup)    "
echo "  Navigation • Volume Slider • Mute • Playback (Zero TELUS Touch) "
echo "=================================================================="
echo ""

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: This script is for macOS (MacBook Pro / Mac). On Windows, run sony-buttons-windows.ps1."
  exit 1
fi

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js not found. Run start-mac.command first."
  exit 1
fi

NPM_PREFIX="$(npm prefix -g)"
export PATH="$NPM_PREFIX/bin:$PATH"
NPM_GLOBAL_MODULES="$NPM_PREFIX/lib/node_modules"
BRAVIA_DIR="$NPM_GLOBAL_MODULES/homebridge-bravia-enhanced"

if [[ ! -d "$BRAVIA_DIR" ]]; then
  echo "-> Installing Sony Bravia TV Homebridge plugin..."
  sudo npm install -g homebridge-bravia-enhanced@latest </dev/tty
fi

STORAGE_DIR="$HOME/.homebridge"
CONFIG_FILE="$STORAGE_DIR/config.json"
if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "Error: $CONFIG_FILE not found. Run start-mac.command first so your Sony TV is discovered."
  exit 1
fi

if [[ "$MODE" == "enable" ]]; then
  echo "-> Adding individual Navigation, Volume, Mute & Playback IRCC buttons to homebridge-bravia-enhanced..."
  sudo env "BRAVIA_INDEX=$BRAVIA_DIR/index.js" node -e '
const fs = require("node:fs");
const fp = process.env.BRAVIA_INDEX;
const MARKER = "// TELUS-SONY-BUTTONS-PATCH-V1";
let src = fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
if (!src.startsWith(MARKER)) {
  src = src.replace(
    "const VIRTUAL_INPUTS = [\n  { name: \x27Teletext\x27, uri: \x27ircc:Teletext\x27 },",
    "const VIRTUAL_INPUTS = [\n  { name: \x27Nav Up\x27, uri: \x27ircc:Up\x27, alwaysButton: true },\n  { name: \x27Nav Down\x27, uri: \x27ircc:Down\x27, alwaysButton: true },\n  { name: \x27Nav Left\x27, uri: \x27ircc:Left\x27, alwaysButton: true },\n  { name: \x27Nav Right\x27, uri: \x27ircc:Right\x27, alwaysButton: true },\n  { name: \x27Select OK\x27, uri: \x27ircc:Confirm\x27, alwaysButton: true },\n  { name: \x27Back\x27, uri: \x27ircc:Return\x27, alwaysButton: true },\n  { name: \x27Exit\x27, uri: \x27ircc:Exit\x27, alwaysButton: true },\n  { name: \x27Volume Up\x27, uri: \x27ircc:VolumeUp\x27, alwaysButton: true },\n  { name: \x27Volume Down\x27, uri: \x27ircc:VolumeDown\x27, alwaysButton: true },\n  { name: \x27Mute Toggle\x27, uri: \x27ircc:Mute\x27, alwaysButton: true },\n  { name: \x27Play\x27, uri: \x27ircc:Play\x27, alwaysButton: true },\n  { name: \x27Pause\x27, uri: \x27ircc:Pause\x27, alwaysButton: true },\n  { name: \x27Stop\x27, uri: \x27ircc:Stop\x27, alwaysButton: true },\n  { name: \x27Rewind\x27, uri: \x27ircc:Rewind\x27, alwaysButton: true },\n  { name: \x27Fast Forward\x27, uri: \x27ircc:Forward\x27, alwaysButton: true },\n  { name: \x27Previous Track\x27, uri: \x27ircc:Prev\x27, alwaysButton: true },\n  { name: \x27Next Track\x27, uri: \x27ircc:Next\x27, alwaysButton: true },\n  { name: \x27Teletext\x27, uri: \x27ircc:Teletext\x27 },"
  );
  src = src.replace(
    "const IRCC_FALLBACK = {\n  Teletext: \x27AAAAAQAAAAEAAAA/Aw==\x27,",
    "const IRCC_FALLBACK = {\n  Up: \x27AAAAAQAAAAEAAAB0Aw==\x27,\n  Down: \x27AAAAAQAAAAEAAAB1Aw==\x27,\n  Left: \x27AAAAAQAAAAEAAAA0Aw==\x27,\n  Right: \x27AAAAAQAAAAEAAAAzAw==\x27,\n  Confirm: \x27AAAAAQAAAAEAAABlAw==\x27,\n  Return: \x27AAAAAgAAAJcAAAAjAw==\x27,\n  Exit: \x27AAAAAQAAAAEAAABjAw==\x27,\n  VolumeUp: \x27AAAAAQAAAAEAAAASAw==\x27,\n  VolumeDown: \x27AAAAAQAAAAEAAAATAw==\x27,\n  Mute: \x27AAAAAQAAAAEAAAAUAw==\x27,\n  Play: \x27AAAAAgAAAJcAAAAaAw==\x27,\n  Pause: \x27AAAAAgAAAJcAAAAZAw==\x27,\n  Stop: \x27AAAAAgAAAJcAAAAYAw==\x27,\n  Rewind: \x27AAAAAgAAAJcAAAAbAw==\x27,\n  Forward: \x27AAAAAgAAAJcAAAAcAw==\x27,\n  Prev: \x27AAAAAgAAAJcAAAA8Aw==\x27,\n  Next: \x27AAAAAgAAAJcAAAA9Aw==\x27,\n  Teletext: \x27AAAAAQAAAAEAAAA/Aw==\x27,"
  );
  src = src.replace(
    "  _initSideAccessories() {\n    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;\n    const full = this._readFullScanCache();\n    const selUris = this.getSelectedChannelUris();\n    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;\n    this._refreshSideAccessories(full, picked);\n  }",
    "  _initSideAccessories() {\n    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;\n    const full = this._readFullScanCache();\n    if (this.functionsAccessory && !full.some((c) => Array.isArray(c) && String(c[1] || \x27\x27).indexOf(\x27ircc:\x27) === 0)) {\n      VIRTUAL_INPUTS.forEach((v) => {\n        if (!v.needs) full.push([v.name, v.uri, Characteristic.InputSourceType.OTHER]);\n      });\n    }\n    const selUris = this.getSelectedChannelUris();\n    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;\n    this._refreshSideAccessories(full, picked);\n  }"
  );
  src = src.replace(
    "if (keys && !keys[key]) return;",
    "if (keys && !keys[key] && !v.alwaysButton) return;"
  );
  src = src.replace(
    "if (this.power) this.sendRemoteFunction(key);",
    "this.sendRemoteFunction(key);"
  );
  fs.writeFileSync(fp, MARKER + "\n" + src, "utf8");
}
' </dev/tty
fi

echo "-> Updating Sony Bravia TV config in $CONFIG_FILE (mode: $MODE, zero touch to TELUS Security)..."
CONFIG_FILE="$CONFIG_FILE" MODE="$MODE" node -e '
const fs = require("node:fs");
const file = process.env.CONFIG_FILE;
const enable = process.env.MODE === "enable";
const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
const platforms = Array.isArray(cfg.platforms) ? cfg.platforms : [];
const bravia = platforms.find(p => p && p.platform === "BraviaPlatform");
if (!bravia || !Array.isArray(bravia.tvs) || bravia.tvs.length === 0) {
  console.error("No Sony Bravia TVs found in BraviaPlatform.tvs yet. Turn on your Sony TV and run start-mac.command first.");
  process.exit(1);
}
for (const tv of bravia.tvs) {
  if (!tv || typeof tv !== "object") continue;
  if (enable) {
    tv.soundoutput = tv.soundoutput || "speaker";
    tv.volumeAccessory = true;
    tv.volumeAccessoryType = tv.volumeAccessoryType || "fan";
    tv.muteSwitch = true;
    if (tv.volumeUI === undefined) tv.volumeUI = true;
    tv.functionsAccessory = true;
    console.log(`   + Enabled Volume/Mute & Individual Remote Buttons for "${tv.name}" (${tv.ip})`);
  } else {
    tv.volumeAccessory = false;
    tv.muteSwitch = false;
    tv.functionsAccessory = false;
    console.log(`   - Disabled extra Volume/Mute & Individual Remote Buttons for "${tv.name}" (${tv.ip})`);
  }
}
fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + "\n", { mode: 0o600 });
'
chmod 600 "$CONFIG_FILE" 2>/dev/null || true

TARGET_USER="${SUDO_USER:-$USER}"
echo "-> Restarting Homebridge background service..."
sudo env "PATH=$PATH" hb-service restart --user "$TARGET_USER" -U "$STORAGE_DIR" </dev/tty || \
  sudo env "PATH=$PATH" hb-service start --user "$TARGET_USER" -U "$STORAGE_DIR" </dev/tty

echo ""
if [[ "$MODE" == "enable" ]]; then
  echo "Done! Individual Sony Bravia controls are now published:"
  echo "  1. Open Apple Home on your iPhone -> tap '+' -> Add Accessory -> More Options..."
  echo "  2. Tap '<TV Name> Volume' (Volume slider + Mute switch) and '<TV Name> Functions'"
  echo "     (Nav Up/Down/Left/Right/Select/Back/Home/Exit, Volume Up/Down/Mute, Play/Pause/Stop/Rewind/Fast Forward/Prev/Next)"
  echo "     and enter your 8-digit Homebridge setup PIN from http://localhost:8581."
  echo "  3. Optional: run 'start-windows.ps1 -ResyncFromMac' + 'sony-buttons-windows.ps1' on Windows to mirror Secondary."
else
  echo "Done! Extra Sony Bravia button accessories have been disabled."
fi
