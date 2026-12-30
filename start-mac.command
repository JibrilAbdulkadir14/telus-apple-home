#!/usr/bin/env bash
set -euo pipefail
umask 077
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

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

if [[ ! -d "$NPM_GLOBAL_MODULES/werift" || ! -f "$NPM_GLOBAL_MODULES/ffmpeg-for-homebridge/ffmpeg" ]]; then
  echo "-> Installing native TELUS Camera WebRTC & FFmpeg live streaming libraries (zero Docker/NAS)..."
  sudo npm install -g --allow-scripts=ffmpeg-for-homebridge ffmpeg-for-homebridge werift </dev/tty
  if [[ -f "$NPM_GLOBAL_MODULES/ffmpeg-for-homebridge/install.js" && ! -f "$NPM_GLOBAL_MODULES/ffmpeg-for-homebridge/ffmpeg" ]]; then
    FF_VER="$(node -p 'require(process.argv[1]).version' "$NPM_GLOBAL_MODULES/ffmpeg-for-homebridge/package.json")"
    sudo env "npm_package_version=$FF_VER" node "$NPM_GLOBAL_MODULES/ffmpeg-for-homebridge/install.js" </dev/tty || true
  fi
fi

if [[ ! -d "$NPM_GLOBAL_MODULES/homebridge-qolsys" ]]; then
  echo "-> Installing Qolsys local Homebridge plugin..."
  sudo npm install -g --ignore-scripts homebridge-qolsys </dev/tty
fi

if [[ ! -d "$NPM_GLOBAL_MODULES/homebridge-bravia-enhanced" ]]; then
  echo "-> Installing Sony Bravia TV Homebridge plugin (isolated Child Bridge)..."
  sudo npm install -g homebridge-bravia-enhanced@latest </dev/tty
fi

NEED_DYSON="1"
if [[ -f "$NPM_GLOBAL_MODULES/homebridge-dyson-pure-cool/package.json" ]]; then
  DYSON_VER="$(node -p 'try { require(process.argv[1]).version } catch { "" }' "$NPM_GLOBAL_MODULES/homebridge-dyson-pure-cool/package.json")"
  if [[ "$DYSON_VER" != "2.8.2" && -n "$DYSON_VER" ]]; then
    NEED_DYSON="0"
  fi
fi
if [[ "$NEED_DYSON" == "1" ]]; then
  echo "-> Installing Dyson Smart Home Homebridge v2 plugin (isolated Child Bridge)..."
  sudo npm install -g homebridge-dyson-pure-cool@latest </dev/tty
fi

if [[ -d "$SCRIPT_DIR/plugins/homebridge-whirlpool-laundry" ]]; then
  echo "-> Installing Whirlpool Smart Laundry Homebridge plugin (isolated Child Bridge)..."
  sudo rm -rf "$NPM_GLOBAL_MODULES/homebridge-whirlpool-laundry"
  sudo cp -R "$SCRIPT_DIR/plugins/homebridge-whirlpool-laundry" "$NPM_GLOBAL_MODULES/homebridge-whirlpool-laundry"
  sudo chmod -R a+rX "$NPM_GLOBAL_MODULES/homebridge-whirlpool-laundry"
fi

if [[ -d "$SCRIPT_DIR/plugins/homebridge-peloton-bike" ]]; then
  echo "-> Installing Peloton Smart Bike Homebridge plugin (isolated Child Bridge)..."
  sudo rm -rf "$NPM_GLOBAL_MODULES/homebridge-peloton-bike"
  sudo cp -R "$SCRIPT_DIR/plugins/homebridge-peloton-bike" "$NPM_GLOBAL_MODULES/homebridge-peloton-bike"
  sudo chmod -R a+rX "$NPM_GLOBAL_MODULES/homebridge-peloton-bike"
fi

if [[ -d "$SCRIPT_DIR/plugins/homebridge-computer-control" ]]; then
  echo "-> Installing MacBook Pro & Windows PC Homebridge plugin (isolated Child Bridge)..."
  sudo rm -rf "$NPM_GLOBAL_MODULES/homebridge-computer-control"
  sudo cp -R "$SCRIPT_DIR/plugins/homebridge-computer-control" "$NPM_GLOBAL_MODULES/homebridge-computer-control"
  sudo chmod -R a+rX "$NPM_GLOBAL_MODULES/homebridge-computer-control"
fi

if [[ -f "$SCRIPT_DIR/plugins/dyson-pair-ui/credentials-generator-website.js" && -d "$NPM_GLOBAL_MODULES/homebridge-dyson-pure-cool/src" ]]; then
  echo "-> Upgrading Dyson pairing UI (http://localhost:48000/pair) to match Sony TV pairing & locking to localhost..."
  sudo cp "$SCRIPT_DIR/plugins/dyson-pair-ui/credentials-generator-website.js" "$NPM_GLOBAL_MODULES/homebridge-dyson-pure-cool/src/credentials-generator-website.js"
  sudo chmod 644 "$NPM_GLOBAL_MODULES/homebridge-dyson-pure-cool/src/credentials-generator-website.js"
fi

if [[ -f "$NPM_GLOBAL_MODULES/homebridge-bravia-enhanced/index.js" ]]; then
  echo "-> Locking Sony Bravia web UI strictly to 127.0.0.1 & ensuring Sony TV Functions IRCC buttons are installed..."
  sudo env "BRAVIA_SEC_INDEX=$NPM_GLOBAL_MODULES/homebridge-bravia-enhanced/index.js" node -e '
const fs = require("node:fs");
const fp = process.env.BRAVIA_SEC_INDEX;
const MARKER_BTN = "// TELUS-SONY-BUTTONS-PATCH-V1";
const MARKER = "// TELUS-BRAVIA-LOCALHOST-PATCH-V1";
let src = fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
let changed = false;
if (!src.includes(MARKER_BTN) && src.includes("const VIRTUAL_INPUTS = [")) {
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
  src = src.replace("if (keys && !keys[key]) return;", "if (keys && !keys[key] && !v.alwaysButton) return;");
  src = src.replace("if (this.power) this.sendRemoteFunction(key);", "this.sendRemoteFunction(key);");
  src = MARKER_BTN + "\n" + src;
  changed = true;
}
if (!src.includes(MARKER) && src.includes("this.webServer = http.createServer")) {
  src = src.replace(
    "    this.webServer = http.createServer((req, res) => {",
    "    this.webServer = http.createServer((req, res) => {\n      const _ra = String(req.socket?.remoteAddress || \"\");\n      const _loopback = _ra === \"127.0.0.1\" || _ra === \"::1\" || _ra === \"::ffff:127.0.0.1\";\n      const _host = String(req.headers?.host || \"\").trim().toLowerCase();\n      const _port = self.channelSelectorPort;\n      const _validHost = _host === \"localhost:\" + _port || _host === \"127.0.0.1:\" + _port || _host === \"[::1]:\" + _port || _host === \"localhost\" || _host === \"127.0.0.1\";\n      const _origin = String(req.headers?.origin || \"\").trim().toLowerCase();\n      const _validOrigin = !_origin || _origin === \"http://localhost:\" + _port || _origin === \"http://127.0.0.1:\" + _port || _origin === \"http://[::1]:\" + _port;\n      res.setHeader(\"X-Frame-Options\", \"DENY\");\n      res.setHeader(\"Referrer-Policy\", \"no-referrer\");\n      if (!_loopback || !_validHost || (req.method !== \"GET\" && req.method !== \"HEAD\" && !_validOrigin)) {\n        res.writeHead(403, { \"Content-Type\": \"text/plain; charset=utf-8\" });\n        res.end(\"Forbidden: localhost access only.\");\n        return;\n      }"
  );
  src = src.replace(
    "this.webServer.listen(this.channelSelectorPort, \x270.0.0.0\x27, () => {",
    "this.webServer.listen(this.channelSelectorPort, \x27127.0.0.1\x27, () => {"
  );
  src = MARKER + "\n" + src;
  changed = true;
}
if (changed) fs.writeFileSync(fp, src, "utf8");
' </dev/tty
fi

STORAGE_DIR="$HOME/.homebridge"
CONFIG_FILE="$STORAGE_DIR/config.json"
STARTUP_OPTS_FILE="$STORAGE_DIR/.uix-hb-service-homebridge-startup.json"
mkdir -p "$STORAGE_DIR"
chmod 700 "$STORAGE_DIR" 2>/dev/null || true

echo "-> Applying TELUS live camera WebRTC/snapshot streaming & motion/doorbell alert patch..."
ADC_PKG_DIR="$NPM_GLOBAL_MODULES/homebridge-node-alarm-dot-com"
if [[ -d "$ADC_PKG_DIR/dist" ]]; then
  if [[ -f "$SCRIPT_DIR/plugins/telus-camera-stream/adc-camera-streamer.cjs" ]]; then
    sudo cp "$SCRIPT_DIR/plugins/telus-camera-stream/adc-camera-streamer.cjs" "$ADC_PKG_DIR/dist/handlers/adc-camera-streamer.cjs"
    sudo chmod 644 "$ADC_PKG_DIR/dist/handlers/adc-camera-streamer.cjs"
  fi
  sudo env "ADC_PKG_DIR=$ADC_PKG_DIR" node -e '
const fs = require("node:fs");
const path = require("node:path");
const MARKER = "// TELUS-APPLE-HOME-CAMERA-PATCH-V1";
const dist = path.join(process.env.ADC_PKG_DIR, "dist");

const cameraJs = `${MARKER}
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CameraHandler = void 0;
const node_alarm_dot_com_1 = require("node-alarm-dot-com");
const BaseHandler_1 = require("./BaseHandler");
let AdcCameraStreamingDelegate = null;
try { ({ AdcCameraStreamingDelegate } = require("./adc-camera-streamer.cjs")); } catch {}
const MOTION_HOLD_MS = 15000;
class CameraHandler extends BaseHandler_1.BaseHandler {
    motionTimers = new Map();
    streamDelegates = new Map();
    constructor(ctx) { super(ctx); }
    _attachCameraStreamController(accessory) {
        if (!AdcCameraStreamingDelegate || this.streamDelegates.has(accessory.UUID)) return;
        const hap = this.ctx.api?.hap;
        if (!hap?.CameraController || typeof accessory.configureController !== "function") return;
        try {
            const delegate = new AdcCameraStreamingDelegate({ accessory, ctx: this.ctx, adcApi: node_alarm_dot_com_1 });
            accessory.configureController(delegate.createController());
            this.streamDelegates.set(accessory.UUID, delegate);
            this.ctx.api?.updatePlatformAccessories?.([accessory]);
        } catch (err) {
            this.ctx.log?.warn?.(\`Could not attach live camera controller for "\${accessory.context.name}": \${err?.message || err}\`);
        }
    }
    add(camera) {
        const { api, log, ignoredDevices } = this.ctx;
        const hap = api.hap;
        const id = camera.id;
        const model = camera.attributes.deviceModel;
        const name = camera.attributes.description;
        const isDoorbell = Boolean(camera.attributes.isDoorbellCamera);
        const accessory = this.createAccessory(id, name);
        accessory.context = { accID: id, name, model, motionDetected: false, motionActiveUntil: 0, isDoorbell, isNotCommunicating: Boolean(camera.attributes.isNotCommunicating), cameraType: "default" };
        if (!ignoredDevices.includes(id)) {
            log.info(\`Adding \${model} "\${name}" (id=\${id}, uuid=\${accessory.UUID})\`);
            if (isDoorbell) {
                this.ctx.addAccessory(accessory, hap.Service.Doorbell, model);
                if (!accessory.getService(hap.Service.MotionSensor)) accessory.addService(hap.Service.MotionSensor);
            } else {
                this.ctx.addAccessory(accessory, hap.Service.MotionSensor, model);
            }
            this.setup(accessory);
            this.stat(accessory, camera);
        }
    }
    setup(accessory) {
        const { api } = this.ctx;
        const hap = api.hap;
        accessory.context.motionDetected = Boolean(accessory.context.motionDetected);
        accessory.context.motionActiveUntil = Number(accessory.context.motionActiveUntil) || 0;
        this.setAccessoryInfo(accessory, accessory.context.model);
        this.registerIdentify(accessory);
        if (accessory.context.isDoorbell) {
            const db = accessory.getService(hap.Service.Doorbell);
            if (db) {
                db.setPrimaryService(true);
                db.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent).removeAllListeners("get").on("get", cb => cb(null, null));
            }
        }
        let ms = accessory.getService(hap.Service.MotionSensor);
        if (!ms) ms = accessory.addService(hap.Service.MotionSensor);
        ms.getCharacteristic(hap.Characteristic.MotionDetected).removeAllListeners("get").on("get", cb => cb(null, Boolean(accessory.context.motionDetected)));
        this._attachCameraStreamController(accessory);
    }
    reconcileDoorbell(accessory, camera) {
        const hap = this.ctx.api.hap;
        const isDoorbell = Boolean(camera.attributes.isDoorbellCamera);
        if (accessory.context.isDoorbell === isDoorbell) return;
        accessory.context.isDoorbell = isDoorbell;
        if (isDoorbell) {
            if (!accessory.getService(hap.Service.Doorbell)) accessory.addService(hap.Service.Doorbell);
        } else {
            const db = accessory.getService(hap.Service.Doorbell);
            if (db) accessory.removeService(db);
        }
        this.setup(accessory);
    }
    stat(accessory, camera) {
        const wasOffline = Boolean(accessory.context.isNotCommunicating);
        const nowOffline = Boolean(camera?.attributes?.isNotCommunicating);
        accessory.context.isNotCommunicating = nowOffline;
        if (nowOffline && !wasOffline) this.ctx.log?.warn?.(\`[TELUS Camera] "\${accessory.context.name}" (\${accessory.context.model}) is currently offline / not communicating with TELUS.\`);
        this.reconcileDoorbell(accessory, camera);
        this._attachCameraStreamController(accessory);
        const hap = this.ctx.api.hap;
        if (accessory.context.motionDetected && Date.now() >= (accessory.context.motionActiveUntil || 0)) {
            accessory.context.motionDetected = false;
            accessory.getService(hap.Service.MotionSensor)?.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(false);
        }
    }
    triggerMotionPulse(accessory, eventType) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const notify = log.logger ? log.logger.info.bind(log.logger) : log.warn.bind(log);
        notify(\`Camera motion/activity detected for "\${accessory.context.name}" (\${accessory.context.accID}, eventType=\${eventType})\`);
        accessory.context.motionDetected = true;
        accessory.context.motionActiveUntil = Date.now() + MOTION_HOLD_MS;
        const ms = accessory.getService(hap.Service.MotionSensor);
        ms?.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(true);
        const prev = this.motionTimers.get(accessory.UUID);
        if (prev) clearTimeout(prev);
        const t = setTimeout(() => {
            this.motionTimers.delete(accessory.UUID);
            accessory.context.motionDetected = false;
            accessory.context.motionActiveUntil = 0;
            ms?.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(false);
        }, MOTION_HOLD_MS);
        if (typeof t.unref === "function") t.unref();
        this.motionTimers.set(accessory.UUID, t);
    }
    statFromWebSocket(accessory, eventType) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        if (eventType === node_alarm_dot_com_1.WebSocketEventTypes.VideoCameraTriggered && accessory.context.isDoorbell) {
            const notify = log.logger ? log.logger.info.bind(log.logger) : log.warn.bind(log);
            notify(\`Doorbell ring detected for "\${accessory.context.name}" (\${accessory.context.accID})\`);
            accessory.getService(hap.Service.Doorbell)?.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent).updateValue(hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
        }
        this.triggerMotionPulse(accessory, eventType);
        return true;
    }
}
exports.CameraHandler = CameraHandler;
`;

fs.writeFileSync(path.join(dist, "handlers", "CameraHandler.js"), cameraJs, "utf8");

const idxPath = path.join(dist, "index.js");
let idx = fs.readFileSync(idxPath, "utf8");
if (!idx.startsWith(MARKER)) {
  idx = idx.replace(
    "const client = new WebSocket(wsUrl);",
    "let WsImpl = globalThis.WebSocket; for (const cand of [path_1.default.resolve(__dirname, \"../../homebridge-config-ui-x/node_modules/ws\"), path_1.default.resolve(__dirname, \"../../homebridge-qolsys/node_modules/ws\"), \"ws\"]) { try { const mod = require(cand); WsImpl = mod.WebSocket || mod.default || mod; break; } catch {} } const client = WsImpl !== globalThis.WebSocket ? new WsImpl(wsUrl, { headers: { Origin: \"https://www.alarm.com\", \"User-Agent\": \"Mozilla/5.0\" } }) : new WsImpl(wsUrl);"
  );
  idx = idx.replace(
    "const wsEvent = JSON.parse(event.data);",
    "const wsEvent = JSON.parse(typeof event.data === \"string\" ? event.data : String(event.data));"
  );
  idx = idx.replace(
    "const deviceId = String(`${event.UnitId}-${event.DeviceId}`);\n            const matchesId = (id) => id === deviceId || id.endsWith(\x27/\x27 + deviceId);\n            const accessory = this.accessories.find((a) => matchesId(a.context.accID));",
    "const deviceId = String(`${event.UnitId}-${event.DeviceId}`);\n            const rawDevSuffix = event.DeviceId !== undefined && event.DeviceId !== null ? `-${event.DeviceId}` : \"\";\n            const matchesId = (id) => id === deviceId || id.endsWith(\x27/\x27 + deviceId);\n            const accessory = this.accessories.find((a) => matchesId(String(a.context.accID || \"\"))) || (rawDevSuffix ? this.accessories.find((a) => String(a.context.accID || \"\").endsWith(rawDevSuffix)) : undefined);"
  );
  idx = idx.replace(
    /else if \(\(0, Contexts_1\.isCamera\)\(accessory\)\) \{[\s\S]*?this\.cameraHandler\.statFromWebSocket\(accessory, EventType\);[\s\S]*?\}\s*\}/,
    "else if ((0, Contexts_1.isCamera)(accessory)) {\n                this.cameraHandler.statFromWebSocket(accessory, EventType);\n            }"
  );
  fs.writeFileSync(idxPath, MARKER + "\n" + idx, "utf8");
}
' </dev/tty
fi

for HAP_CAND in "$NPM_GLOBAL_MODULES/homebridge/node_modules/@homebridge/hap-nodejs/dist/lib/HAPServer.js" "$NPM_GLOBAL_MODULES/@homebridge/hap-nodejs/dist/lib/HAPServer.js"; do
  if [[ -f "$HAP_CAND" ]]; then
    echo "-> Restricting Homebridge UI Accessory Control (-I) strictly to same-host loopback while keeping Accessories tab active..."
    sudo env "HAP_SERVER_JS=$HAP_CAND" node -e '
const fs = require("node:fs");
const fp = process.env.HAP_SERVER_JS;
const MARKER = "// TELUS-HAP-LOCALHOST-INSECURE-V1";
let src = fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
if (!src.includes(MARKER) && src.includes("handleAccessories(connection,")) {
  if (!src.includes("from \x27node:os\x27") && !src.includes("from \"node:os\"") && !src.includes("require(\"os\")")) {
    if (src.includes("import { EventEmitter } from \x27node:events\x27;")) {
      src = src.replace("import { EventEmitter } from \x27node:events\x27;", "import { EventEmitter } from \x27node:events\x27;\nimport os from \x27node:os\x27;");
    } else if (src.includes("\"use strict\";")) {
      src = src.replace("\"use strict\";", "\"use strict\";\nconst os = require(\"os\");");
    }
  }
  src = src.replace(
    "        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));\n    }",
    "        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));\n    }\n    _allowInsecureForConnection(connection) {\n        if (!this.allowInsecureRequest) return false;\n        const ra = String(connection?.remoteAddress || \"\").replace(/^::ffff:/, \"\");\n        if (!ra) return false;\n        if (ra === \"127.0.0.1\" || ra === \"::1\") return true;\n        const la = String(connection?.localAddress || \"\").replace(/^::ffff:/, \"\");\n        if (ra === la) return true;\n        for (const list of Object.values((typeof os !== \"undefined\" && os.networkInterfaces ? os.networkInterfaces() : null) || {})) {\n            for (const iface of list || []) { if (iface && iface.address === ra) return true; }\n        }\n        return false;\n    }"
  );
  src = src.replace("const maxBodySize = connection.isAuthenticated() || this.allowInsecureRequest", "const maxBodySize = connection.isAuthenticated() || this._allowInsecureForConnection(connection)");
  src = src.replace("handleIdentifyRequest(_connection, _url, _request, _data, response) {\n        // POST body is empty\n        if (this.accessoryInfo.paired() && !this.allowInsecureRequest) {", "handleIdentifyRequest(connection, _url, _request, _data, response) {\n        // POST body is empty\n        if (this.accessoryInfo.paired() && !this._allowInsecureForConnection(connection)) {");
  src = src.replaceAll("!this.allowInsecureRequest && this.accessoryInfo.paired()", "!this._allowInsecureForConnection(connection) && this.accessoryInfo.paired()");
  src = src.replaceAll("!this.allowInsecureRequest && !connection.isAuthenticated()", "!this._allowInsecureForConnection(connection) && !connection.isAuthenticated()");
  src = src.replaceAll("!(this.allowInsecureRequest && authorizationBuffer", "!(this._allowInsecureForConnection(connection) && authorizationBuffer");
  fs.writeFileSync(fp, MARKER + "\n" + src, "utf8");
}
' </dev/tty
  fi
done
# Do not collect or transmit provider credentials from this public installer.
echo "-> Configure your own TELUS / Alarm.com credentials only in your local Homebridge UI; existing settings are preserved."

echo "-> Scanning home Wi-Fi for Sony Bravia TVs & configuring isolated Sony/Dyson/Whirlpool Child Bridges (zero touch to TELUS/Alarm.com)..."
CONFIG_FILE="$CONFIG_FILE" STARTUP_OPTS_FILE="$STARTUP_OPTS_FILE" NPM_GLOBAL_MODULES="$NPM_GLOBAL_MODULES" node -e '
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const dgram = require("node:dgram");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");

const file = process.env.CONFIG_FILE;
const hex = () => crypto.randomInt(0, 256).toString(16).toUpperCase().padStart(2, "0");
const makeMac = () => ["0E", hex(), hex(), hex(), hex(), hex()].join(":");
const makePin = () => {
  const raw = String(crypto.randomInt(10000000, 100000000));
  return `${raw.slice(0, 3)}-${raw.slice(3, 5)}-${raw.slice(5)}`;
};

function getPrimaryLanIp() {
  const skip = /^(?:lo|utun|awdl|llw|bridge|docker|veth|tun|tap|wg|gif|stf|vmnet)/i;
  for (const [name, addrs] of Object.entries(os.networkInterfaces() || {})) {
    if (skip.test(name)) continue;
    const v4 = (addrs || []).find(a => (a.family === "IPv4" || a.family === 4) && !a.internal && !a.address.startsWith("169.254."));
    if (v4 && v4.address !== "192.168.56.1") return v4.address;
  }
  return "";
}

function browseCastNames(localIp) {
  return new Promise(resolve => {
    const names = new Map();
    if (!localIp) return resolve(names);
    const h = Buffer.alloc(12);
    h.writeUInt16BE(0x2244, 0);
    h.writeUInt16BE(1, 4);
    const parts = [h];
    for (const lbl of ["_googlecast", "_tcp", "local"]) {
      const b = Buffer.from(lbl, "ascii");
      parts.push(Buffer.from([b.length]), b);
    }
    parts.push(Buffer.from([0]));
    const t = Buffer.alloc(4);
    t.writeUInt16BE(12, 0);
    t.writeUInt16BE(0x8001, 2);
    parts.push(t);
    const pkt = Buffer.concat(parts);

    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    sock.on("error", () => {});
    sock.on("message", (msg, rinfo) => {
      const txt = msg.toString("latin1");
      const m = txt.match(/fn=([^\x00-\x1f]+)/);
      if (m && m[1] && rinfo?.address) names.set(rinfo.address, m[1].trim());
    });
    sock.bind(0, localIp, () => {
      try { sock.send(pkt, 5353, "224.0.0.251"); } catch {}
    });
    setTimeout(() => { try { sock.close(); } catch {} resolve(names); }, 1200);
  });
}

function probeSony(ip) {
  return new Promise(resolve => {
    const body = JSON.stringify({ id: 1, method: "getInterfaceInformation", version: "1.0", params: [] });
    let done = false;
    const finish = val => { if (!done) { done = true; resolve(val); } };
    const req = http.request({
      host: ip,
      port: 80,
      path: "/sony/system",
      method: "POST",
      timeout: 1000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, res => {
      if (res.statusCode !== 200) { res.resume(); return finish(null); }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", c => { if (data.length < 4096) data += c; });
      res.on("end", () => {
        try {
          const j = JSON.parse(data);
          const r = j?.result?.[0];
          if (r && r.productCategory === "tv") return finish({ ip, modelName: r.modelName || "Sony Bravia TV" });
        } catch {}
        finish(null);
      });
    });
    req.on("timeout", () => { req.destroy(); finish(null); });
    req.on("error", () => finish(null));
    req.write(body);
    req.end();
  });
}

function lookupMac(ip) {
  try {
    const out = execFileSync("arp", ["-n", ip], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] });
    const m = out.match(/([0-9a-fA-F]{1,2}(?::[0-9a-fA-F]{1,2}){5})/);
    if (m) return m[1].split(":").map(x => x.padStart(2, "0").toUpperCase()).join(":");
  } catch {}
  return "";
}

(async () => {
  const localIp = getPrimaryLanIp();
  const castNames = await browseCastNames(localIp);
  const discovered = [];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(localIp)) {
    const prefix = localIp.split(".").slice(0, 3).join(".");
    const ips = [];
    for (let i = 2; i <= 254; i++) {
      const cand = `${prefix}.${i}`;
      if (cand !== localIp) ips.push(cand);
    }
    for (let i = 0; i < ips.length; i += 45) {
      const found = await Promise.all(ips.slice(i, i + 45).map(probeSony));
      for (const item of found) {
        if (item) {
          item.name = castNames.get(item.ip) || item.modelName || "Sony Bravia TV";
          item.mac = lookupMac(item.ip);
          discovered.push(item);
        }
      }
    }
  }

  let cfg = {};
  if (fs.existsSync(file)) {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  const mainMac = cfg.bridge?.username || makeMac();
  const suffix = mainMac.slice(-5).replace(":", "");
  cfg.bridge = {
    name: cfg.bridge?.name || `Homebridge ${suffix}`,
    username: mainMac,
    port: cfg.bridge?.port || 51826,
    pin: cfg.bridge?.pin || makePin(),
    ...cfg.bridge,
    advertiser: "ciao"
  };
  cfg.accessories = Array.isArray(cfg.accessories) ? cfg.accessories : [];
  cfg.platforms = Array.isArray(cfg.platforms) ? cfg.platforms : [];
  if (!cfg.platforms.some(p => p && p.platform === "config")) {
    cfg.platforms.push({ name: "Config", port: 8581, platform: "config", host: "127.0.0.1", auth: "form" });
  }
  for (const p of cfg.platforms) {
    if (p && p.platform === "config") {
      p.host = "127.0.0.1";
      p.auth = "form";
    }
  }

  // Merge Sony Bravia TVs in isolated Child Bridge (never modifies Alarmdotcom).
  const defaultApps = [{ title: "Netflix" }, { title: "YouTube" }, { title: "Prime Video" }, { title: "Disney" }, { title: "Apple TV" }, { title: "Spotify" }];
  let bIdx = cfg.platforms.findIndex(p => p && p.platform === "BraviaPlatform");
  const prevB = bIdx >= 0 ? cfg.platforms[bIdx] : null;
  const tvs = Array.isArray(prevB?.tvs) ? prevB.tvs : [];
  const usedPorts = new Set(tvs.map(t => Number(t?.serverPort)).filter(n => Number.isInteger(n) && n > 0));
  const usedNames = new Set(tvs.map(t => String(t?.name || "").toLowerCase()).filter(Boolean));
  const nextPort = () => { let p = 8999; while (usedPorts.has(p)) p--; usedPorts.add(p); return p; };
  const normMac = m => { const h = String(m || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase(); return h.length === 12 ? h.match(/.{2}/g).join(":") : ""; };

  for (const d of discovered) {
    const dMac = normMac(d.mac);
    const hit = tvs.find(t => t.ip === d.ip || (dMac && normMac(t.mac) === dMac));
    if (hit) {
      hit.ip = d.ip;
      if (dMac && !hit.mac) hit.mac = dMac;
      if (!hit.serverPort) hit.serverPort = nextPort();
      if (hit.externalaccessory === undefined) hit.externalaccessory = true;
    } else {
      let nm = String(d.name || "Sony Bravia TV").trim() || "Sony Bravia TV";
      let k = 2;
      const base = nm;
      while (usedNames.has(nm.toLowerCase())) nm = `${base} ${k++}`;
      usedNames.add(nm.toLowerCase());
      const entry = {
        name: nm,
        ip: d.ip,
        serverPort: nextPort(),
        externalaccessory: true,
        soundoutput: "speaker",
        sources: ["extInput:hdmi"],
        applications: defaultApps,
        maxInputSources: 40
      };
      if (dMac) entry.mac = dMac;
      tvs.push(entry);
      console.log(`   + Discovered Sony Bravia TV: "${nm}" (${d.ip})`);
    }
  }

  const braviaBlock = {
    name: prevB?.name || "Sony Bravia TV",
    platform: "BraviaPlatform",
    ...(prevB || {}),
    autoscan: prevB?.autoscan !== false,
    tvs,
    _bridge: prevB?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: "Sony Bravia TV Bridge"
    }
  };
  if (bIdx >= 0) cfg.platforms[bIdx] = braviaBlock; else cfg.platforms.push(braviaBlock);

  // Merge Dyson Pure Cool in isolated Child Bridge (never modifies Alarmdotcom).
  let dIdx = cfg.platforms.findIndex(p => p && p.platform === "DysonPureCoolPlatform");
  const prevD = dIdx >= 0 ? cfg.platforms[dIdx] : null;
  const dysonBlock = {
    name: prevD?.name || "Dyson",
    platform: "DysonPureCoolPlatform",
    devices: Array.isArray(prevD?.devices) ? prevD.devices : [],
    updateInterval: prevD?.updateInterval || 60000,
    credentialsGeneratorPort: prevD?.credentialsGeneratorPort || 48000,
    ...(prevD || {}),
    _bridge: prevD?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: "Dyson Smart Home Bridge"
    }
  };
  if (!Array.isArray(dysonBlock.devices)) dysonBlock.devices = [];
  if (dIdx >= 0) cfg.platforms[dIdx] = dysonBlock; else cfg.platforms.push(dysonBlock);

  // Merge Whirlpool Smart Laundry (Washer & Dryer) in isolated Child Bridge (never modifies Alarmdotcom).
  let wIdx = cfg.platforms.findIndex(p => p && p.platform === "WhirlpoolLaundryPlatform");
  const prevW = wIdx >= 0 ? cfg.platforms[wIdx] : null;
  const whirlpoolBlock = {
    name: prevW?.name || "Whirlpool Laundry",
    platform: "WhirlpoolLaundryPlatform",
    brand: prevW?.brand || "whirlpool",
    region: prevW?.region || "US",
    pairingPort: prevW?.pairingPort || 48001,
    pollInterval: prevW?.pollInterval || 60000,
    enableDoorSensor: prevW?.enableDoorSensor !== false,
    enableCycleCompleteAlert: prevW?.enableCycleCompleteAlert !== false,
    enableDrumLight: prevW?.enableDrumLight !== false,
    ...(prevW || {}),
    _bridge: prevW?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: "Whirlpool Laundry Bridge"
    }
  };
  if (wIdx >= 0) cfg.platforms[wIdx] = whirlpoolBlock; else cfg.platforms.push(whirlpoolBlock);

  // Merge Peloton Smart Bike in isolated Child Bridge (never modifies Alarmdotcom).
  let pIdx = cfg.platforms.findIndex(p => p && p.platform === "PelotonBikePlatform");
  const prevP = pIdx >= 0 ? cfg.platforms[pIdx] : null;
  const pelotonBlock = {
    name: prevP?.name || "Peloton Bike",
    platform: "PelotonBikePlatform",
    pairingPort: prevP?.pairingPort || 48003,
    pollInterval: prevP?.pollInterval || 45000,
    cooldownMinutes: prevP?.cooldownMinutes ?? 2,
    cyclingOnly: Boolean(prevP?.cyclingOnly),
    enableWorkoutCompleteAlert: prevP?.enableWorkoutCompleteAlert !== false,
    ...(prevP || {}),
    _bridge: prevP?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: "Peloton Smart Bike Bridge"
    }
  };
  if (pIdx >= 0) cfg.platforms[pIdx] = pelotonBlock; else cfg.platforms.push(pelotonBlock);

  // Merge MacBook Pro & Windows PC tiles in isolated Child Bridge (never modifies Alarmdotcom).
  let cIdx = cfg.platforms.findIndex(p => p && p.platform === "ComputerControlPlatform");
  const prevC = cIdx >= 0 ? cfg.platforms[cIdx] : null;
  const computerBlock = {
    name: prevC?.name || "Computers",
    platform: "ComputerControlPlatform",
    macbookName: prevC?.macbookName || "MacBook Pro",
    windowsName: prevC?.windowsName || "Windows PC",
    offAction: prevC?.offAction || "lock",
    enableOccupancySensor: prevC?.enableOccupancySensor !== false,
    pollInterval: prevC?.pollInterval || 15000,
    pairingPort: prevC?.pairingPort || 48004,
    ...(prevC || {}),
    _bridge: prevC?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: "Computers Bridge"
    }
  };
  if (cIdx >= 0) cfg.platforms[cIdx] = computerBlock; else cfg.platforms.push(computerBlock);

  fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + "\n", { mode: 0o600 });

  const sFile = process.env.STARTUP_OPTS_FILE;
  if (sFile) {
    let startup = { debugMode: false, keepOrphans: false, insecureMode: true, env: {} };
    if (fs.existsSync(sFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sFile, "utf8"));
        if (parsed && typeof parsed === "object") {
          startup = { ...startup, ...parsed, insecureMode: true, env: { ...(parsed.env || {}) } };
        }
      } catch {}
    }
    if (process.env.NPM_GLOBAL_MODULES) {
      startup.env.UIX_CUSTOM_PLUGIN_PATH = process.env.NPM_GLOBAL_MODULES;
      startup.env.NODE_PATH = process.env.NPM_GLOBAL_MODULES;
    }
    fs.writeFileSync(sFile, JSON.stringify(startup, null, 4) + "\n", { mode: 0o600 });
  }
})();
'
# Install Encrypted Bidirectional LAN Sync (MacBook <-> Windows) into ~/.homebridge
if [[ -f "$SCRIPT_DIR/lan-sync.cjs" && -f "$SCRIPT_DIR/mac-sync-daemon.cjs" ]]; then
  cp "$SCRIPT_DIR/lan-sync.cjs" "$STORAGE_DIR/lan-sync.cjs"
  cp "$SCRIPT_DIR/mac-sync-daemon.cjs" "$STORAGE_DIR/mac-sync-daemon.cjs"
fi

# Restore permissions on config/startup files so the non-root launchd user can read/write them cleanly.
TARGET_USER="${SUDO_USER:-$USER}"
chown -R "$TARGET_USER" "$STORAGE_DIR" 2>/dev/null || sudo chown -R "$TARGET_USER" "$STORAGE_DIR" 2>/dev/null || true
chmod 700 "$STORAGE_DIR" 2>/dev/null || true
find "$STORAGE_DIR" -type d -exec chmod 700 {} + 2>/dev/null || true
find "$STORAGE_DIR" -type f -exec chmod 600 {} + 2>/dev/null || true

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

if [[ -f "$STORAGE_DIR/mac-sync-daemon.cjs" ]]; then
  echo "-> Registering and starting Encrypted MacBook <-> Windows LAN Sync daemon..."
  SYNC_PLIST="/Library/LaunchDaemons/com.homebridge.lansync.plist"
  NODE_BIN="$(command -v node)"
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
echo "Done! Homebridge is running securely on http://localhost:8581 (localhost-only, sign-in required)"
echo "  - TELUS Security: Child Bridge QR in Homebridge UI -> Plugins -> TELUS Security -> Bridge Settings"
echo "  - Sony Bravia TVs: Pair PIN & discover more TVs at http://localhost:8999/pair"
echo "  - Dyson Smart Home: Guided 2FA & auto-IP pairing at http://localhost:48000/pair"
echo "  - Whirlpool Washer & Dryer: Guided account pairing at http://localhost:48001/pair"
echo "  - Peloton Smart Bike: Guided account/token pairing at http://localhost:48003/pair"
echo "  - MacBook <-> Windows Encrypted Sync: http://localhost:48002/pair  (or run: bash ./sync-homebridge.command)"
