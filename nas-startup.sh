#!/bin/sh
# 24/7 Always-On NAS / Docker Startup Bootstrap for telus-apple-home
# Runs automatically inside homebridge/homebridge:latest (/homebridge/startup.sh)
# before Homebridge launches so all TELUS, Camera, Sony, Dyson, Whirlpool & Peloton
# plugins and localhost security patches are installed with zero manual steps.

set -eu
umask 077

HB_DIR="${UIX_STORAGE_PATH:-/homebridge}"
REPO_DIR="/opt/telus-apple-home"
NODE_MODULES_DIR="${HB_DIR}/node_modules"

mkdir -p "${NODE_MODULES_DIR}" "${HB_DIR}/persist" "${HB_DIR}/plugin-persist"
chmod 700 "${HB_DIR}" "${HB_DIR}/persist" "${HB_DIR}/plugin-persist" 2>/dev/null || true

# 1. Install external Homebridge plugins & native WebRTC/FFmpeg camera dependencies if missing
NEED_INSTALL=""
for pkg in \
  homebridge-node-alarm-dot-com \
  homebridge-qolsys \
  homebridge-bravia-enhanced \
  homebridge-dyson-pure-cool \
  werift \
  ffmpeg-for-homebridge
do
  if [ ! -d "${NODE_MODULES_DIR}/${pkg}" ]; then
    NEED_INSTALL="${NEED_INSTALL} ${pkg}"
  fi
done

if [ -n "${NEED_INSTALL}" ]; then
  echo "[telus-apple-home NAS] Installing plugins:${NEED_INSTALL} ..."
  npm --prefix "${HB_DIR}" install --no-save --no-audit --no-fund \
    --allow-scripts=ffmpeg-for-homebridge ${NEED_INSTALL}
fi

# Ensure static ffmpeg binary is unpacked if ffmpeg-for-homebridge skipped postinstall
if [ -f "${NODE_MODULES_DIR}/ffmpeg-for-homebridge/install.js" ] && [ ! -f "${NODE_MODULES_DIR}/ffmpeg-for-homebridge/ffmpeg" ]; then
  (cd "${NODE_MODULES_DIR}/ffmpeg-for-homebridge" && node install.js) || true
fi

# 2. Copy bundled Whirlpool Laundry, Peloton Bike & Computer Control plugins into /homebridge/node_modules
for bundled in homebridge-whirlpool-laundry homebridge-peloton-bike homebridge-computer-control; do
  if [ -d "${REPO_DIR}/plugins/${bundled}" ]; then
    rm -rf "${NODE_MODULES_DIR}/${bundled}"
    cp -R "${REPO_DIR}/plugins/${bundled}" "${NODE_MODULES_DIR}/${bundled}"
  fi
done

# 3. Apply TELUS Camera Live Streamer, Thermostat/WebSocket fixes, Dyson OTP UI & Sony patches
if [ -f "${REPO_DIR}/setup-lib.mjs" ]; then
  HB_DIR="${HB_DIR}" REPO_DIR="${REPO_DIR}" node --input-type=module <<'EOF'
import fs from 'node:fs';
import path from 'node:path';
import {
  mergeSmartHomePlatforms,
  PATCHED_CAMERA_HANDLER_JS,
  PATCHED_THERMOSTAT_HANDLER_JS,
  transformAdcIndexJs,
  transformBraviaIndexJs,
  transformBraviaLocalhostSecurityJs
} from '/opt/telus-apple-home/setup-lib.mjs';

const hbDir = process.env.HB_DIR || '/homebridge';
const repoDir = process.env.REPO_DIR || '/opt/telus-apple-home';
const nm = path.join(hbDir, 'node_modules');

// Patch TELUS Alarm.com (Thermostat + WebSocket + Live Camera Streamer)
const adcDist = path.join(nm, 'homebridge-node-alarm-dot-com', 'dist');
if (fs.existsSync(adcDist)) {
  const handlersDir = path.join(adcDist, 'handlers');
  fs.mkdirSync(handlersDir, { recursive: true });
  fs.writeFileSync(path.join(handlersDir, 'CameraHandler.js'), PATCHED_CAMERA_HANDLER_JS, 'utf8');
  fs.writeFileSync(path.join(handlersDir, 'ThermostatHandler.js'), PATCHED_THERMOSTAT_HANDLER_JS, 'utf8');
  const streamerSrc = path.join(repoDir, 'plugins', 'telus-camera-stream', 'adc-camera-streamer.cjs');
  if (fs.existsSync(streamerSrc)) {
    fs.copyFileSync(streamerSrc, path.join(handlersDir, 'adc-camera-streamer.cjs'));
  }
  const adcIdx = path.join(adcDist, 'index.js');
  if (fs.existsSync(adcIdx)) {
    fs.writeFileSync(adcIdx, transformAdcIndexJs(fs.readFileSync(adcIdx, 'utf8')), 'utf8');
  }
}

// Patch Sony Bravia Enhanced (IRCC Remote Functions + localhost guard)
const braviaIdx = path.join(nm, 'homebridge-bravia-enhanced', 'index.js');
if (fs.existsSync(braviaIdx)) {
  const raw = fs.readFileSync(braviaIdx, 'utf8');
  fs.writeFileSync(braviaIdx, transformBraviaLocalhostSecurityJs(transformBraviaIndexJs(raw)), 'utf8');
}

// Upgrade Dyson guided localhost pairing UI
const dysonSrc = path.join(repoDir, 'plugins', 'dyson-pair-ui', 'credentials-generator-website.js');
const dysonDst = path.join(nm, 'homebridge-dyson-pure-cool', 'src', 'credentials-generator-website.js');
if (fs.existsSync(dysonSrc) && fs.existsSync(path.dirname(dysonDst))) {
  fs.copyFileSync(dysonSrc, dysonDst);
}

// Ensure config.json has isolated Child Bridges ready without overwriting existing credentials
const cfgPath = path.join(hbDir, 'config.json');
if (fs.existsSync(cfgPath)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const merged = mergeSmartHomePlatforms(cfg, { discoveredSonyTvs: [] });
    if (merged.bridge) merged.bridge.advertiser = 'ciao';
    fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 4) + '\n', { mode: 0o600 });
  } catch {}
}
EOF
fi

# 4. Copy encrypted LAN Sync scripts so you can 1-command sync MacBook/Windows -> NAS anytime
for syncFile in lan-sync.cjs mac-sync-daemon.cjs; do
  if [ -f "${REPO_DIR}/${syncFile}" ]; then
    cp "${REPO_DIR}/${syncFile}" "${HB_DIR}/${syncFile}"
    chmod 600 "${HB_DIR}/${syncFile}" 2>/dev/null || true
  fi
done

if [ -f "${HB_DIR}/mac-sync-daemon.cjs" ]; then
  pgrep -f "mac-sync-daemon.cjs" >/dev/null 2>&1 || \
    UIX_STORAGE_PATH="${HB_DIR}" HBSYNC_ROLE="nas" nohup node "${HB_DIR}/mac-sync-daemon.cjs" >/dev/null 2>&1 &
fi

echo "[telus-apple-home NAS] Ready: TELUS, Live Cameras, Sony TVs, Dyson, Whirlpool & Peloton configured."
