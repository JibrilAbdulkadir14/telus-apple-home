#!/usr/bin/env bash
set -euo pipefail

echo "=========================================================="
echo "  TELUS Security -> Apple Home (Automatic MacBook Setup)  "
echo "=========================================================="
echo ""

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: This automatic setup script is for macOS (MacBook Pro / Mac)."
  exit 1
fi

# Include Homebrew and standard macOS package paths even when launched from Finder.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

install_node_lts() {
  echo "-> Node.js 20+ not found. Downloading official Node.js 24 LTS..."
  local tmp_dir pkg_line pkg_name
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  curl -fsSL "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" -o "$tmp_dir/SHASUMS256.txt"
  pkg_line="$(grep -E '  node-v24\.[0-9]+\.[0-9]+\.pkg$' "$tmp_dir/SHASUMS256.txt" | head -n 1)"
  if [[ -z "$pkg_line" ]]; then
    echo "Error: Could not locate macOS .pkg in official Node.js SHASUMS256.txt."
    exit 1
  fi
  pkg_name="$(echo "$pkg_line" | awk '{print $2}')"

  curl -fL "https://nodejs.org/dist/latest-v24.x/$pkg_name" -o "$tmp_dir/$pkg_name"
  echo "-> Verifying Node.js SHA-256 checksum..."
  (cd "$tmp_dir" && echo "$pkg_line" | shasum -a 256 -c -)

  echo "-> Installing $pkg_name (enter your Mac login password if asked)..."
  sudo installer -pkg "$tmp_dir/$pkg_name" -target / </dev/tty
  export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
}

if ! command -v node >/dev/null 2>&1; then
  install_node_lts
else
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if (( NODE_MAJOR < 20 )); then
    install_node_lts
  fi
fi

echo "-> Using Node.js $(node -v) and npm $(npm -v)"
NPM_PREFIX="$(npm prefix -g)"
export PATH="$NPM_PREFIX/bin:$PATH"

if ! command -v homebridge >/dev/null 2>&1 || ! command -v hb-service >/dev/null 2>&1; then
  echo "-> Installing Homebridge and Homebridge UI (enter your Mac password if asked)..."
  sudo npm install -g \
    --allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor \
    homebridge homebridge-config-ui-x </dev/tty
  NPM_PREFIX="$(npm prefix -g)"
  export PATH="$NPM_PREFIX/bin:$PATH"
fi

NPM_GLOBAL_MODULES="$NPM_PREFIX/lib/node_modules"
if [[ ! -d "$NPM_GLOBAL_MODULES/homebridge-node-alarm-dot-com" ]]; then
  echo "-> Installing TELUS / Alarm.com Homebridge plugin..."
  sudo npm install -g homebridge-node-alarm-dot-com </dev/tty
fi

if [[ ! -d "$NPM_GLOBAL_MODULES/homebridge-qolsys" ]]; then
  echo "-> Installing Qolsys local Homebridge plugin..."
  sudo npm install -g --ignore-scripts homebridge-qolsys </dev/tty
fi

STORAGE_DIR="$HOME/.homebridge"
CONFIG_FILE="$STORAGE_DIR/config.json"
mkdir -p "$STORAGE_DIR"

HAS_ADC="0"
if [[ -f "$CONFIG_FILE" ]]; then
  HAS_ADC="$(CONFIG_FILE="$CONFIG_FILE" node -e '
    const fs = require("node:fs");
    try {
      const c = JSON.parse(fs.readFileSync(process.env.CONFIG_FILE, "utf8"));
      const ok = Array.isArray(c.platforms) && c.platforms.some(p => p.platform === "Alarmdotcom" || p.platform === "QolsysPanel");
      process.stdout.write(ok ? "1" : "0");
    } catch { process.stdout.write("0"); }
  ')"
fi

if [[ "$HAS_ADC" == "0" ]] && [[ -r /dev/tty ]]; then
  echo ""
  echo "----------------------------------------------------------"
  echo "  Optional: Pre-configure your TELUS / Alarm.com login    "
  echo "  (Or press Enter to skip and set it up in the browser)   "
  echo "----------------------------------------------------------"
  read -r -p "Alarm.com Login Name: " HB_ADC_USER </dev/tty || HB_ADC_USER=""
  if [[ -n "$HB_ADC_USER" ]]; then
    read -r -s -p "Alarm.com Password: " HB_ADC_PASS </dev/tty || HB_ADC_PASS=""
    echo ""
    read -r -p "2FA Cookie (twoFactorAuthenticationId, or Enter if none): " HB_ADC_MFA </dev/tty || HB_ADC_MFA=""

    CONFIG_FILE="$CONFIG_FILE" HB_ADC_USER="$HB_ADC_USER" HB_ADC_PASS="$HB_ADC_PASS" HB_ADC_MFA="$HB_ADC_MFA" node -e '
      const fs = require("node:fs");
      const crypto = require("node:crypto");
      const file = process.env.CONFIG_FILE;
      const hex = () => crypto.randomInt(0, 256).toString(16).toUpperCase().padStart(2, "0");
      const makeMac = () => ["0E", hex(), hex(), hex(), hex(), hex()].join(":");
      const makePin = () => {
        const raw = String(crypto.randomInt(10000000, 100000000));
        return `${raw.slice(0, 3)}-${raw.slice(3, 5)}-${raw.slice(5)}`;
      };

      let cfg = {};
      if (fs.existsSync(file)) {
        try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { cfg = {}; }
      }
      const mainMac = cfg.bridge?.username || makeMac();
      const suffix = mainMac.slice(-5).replace(":", "");
      cfg.bridge = {
        name: cfg.bridge?.name || `Homebridge ${suffix}`,
        username: mainMac,
        port: cfg.bridge?.port || 51826,
        pin: cfg.bridge?.pin || makePin(),
        advertiser: "ciao"
      };
      cfg.accessories = Array.isArray(cfg.accessories) ? cfg.accessories : [];
      cfg.platforms = Array.isArray(cfg.platforms)
        ? cfg.platforms.filter(p => p.platform !== "Alarmdotcom")
        : [];
      if (!cfg.platforms.some(p => p.platform === "config")) {
        cfg.platforms.push({ name: "Config", port: 8581, platform: "config" });
      }
      const mfa = (process.env.HB_ADC_MFA || "").trim();
      const adcBlock = {
        name: "TELUS Security",
        username: process.env.HB_ADC_USER.trim(),
        password: process.env.HB_ADC_PASS,
        useMFA: Boolean(mfa),
        logLevel: 2,
        platform: "Alarmdotcom",
        _bridge: {
          username: makeMac(),
          port: crypto.randomInt(52001, 59000),
          name: "TELUS Security Bridge"
        }
      };
      if (mfa) adcBlock.mfaCookie = mfa;
      cfg.platforms.push(adcBlock);
      fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + "\n", { mode: 0o600 });
    '
    chmod 600 "$CONFIG_FILE"
    unset HB_ADC_USER HB_ADC_PASS HB_ADC_MFA
    echo "-> Saved TELUS Security + Child Bridge config to $CONFIG_FILE"
  fi
fi

TARGET_USER="${SUDO_USER:-$USER}"
PLIST="/Library/LaunchDaemons/com.homebridge.server.plist"
if [[ ! -f "$PLIST" ]]; then
  echo ""
  echo "-> Registering and starting Homebridge background service..."
  sudo env "PATH=$PATH" hb-service install --user "$TARGET_USER" -U "$STORAGE_DIR" </dev/tty
else
  echo ""
  echo "-> Restarting Homebridge background service..."
  sudo env "PATH=$PATH" hb-service restart --user "$TARGET_USER" -U "$STORAGE_DIR" </dev/tty || \
    sudo env "PATH=$PATH" hb-service start --user "$TARGET_USER" -U "$STORAGE_DIR" </dev/tty
fi

echo "-> Waiting for Homebridge UI on http://localhost:8581 ..."
for _ in {1..30}; do
  if curl -fsS "http://127.0.0.1:8581" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo ""
echo "-> Opening Homebridge UI in your browser..."
open "http://localhost:8581"

echo ""
echo "Done! Homebridge is running on http://localhost:8581"
echo "In Homebridge UI -> Plugins -> Bridge Settings (wrench icon), scan the Child Bridge QR code with Apple Home on your iPhone!"
