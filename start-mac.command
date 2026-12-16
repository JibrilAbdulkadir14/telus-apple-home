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

STORAGE_DIR="$HOME/.homebridge"
CONFIG_FILE="$STORAGE_DIR/config.json"
mkdir -p "$STORAGE_DIR"

echo "-> Applying TELUS camera motion/vehicle alert patch..."
ADC_PKG_DIR="$NPM_GLOBAL_MODULES/homebridge-node-alarm-dot-com"
if [[ -d "$ADC_PKG_DIR/dist" ]]; then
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
const MOTION_HOLD_MS = 15000;
class CameraHandler extends BaseHandler_1.BaseHandler {
    motionTimers = new Map();
    constructor(ctx) { super(ctx); }
    add(camera) {
        const { api, log, ignoredDevices } = this.ctx;
        const hap = api.hap;
        const id = camera.id;
        const model = camera.attributes.deviceModel;
        const name = camera.attributes.description;
        const isDoorbell = Boolean(camera.attributes.isDoorbellCamera);
        const accessory = this.createAccessory(id, name);
        accessory.context = { accID: id, name, model, motionDetected: false, motionActiveUntil: 0, isDoorbell, cameraType: "default" };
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
        this.reconcileDoorbell(accessory, camera);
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

echo "-> Scanning home Wi-Fi for Sony Bravia TVs & configuring isolated Sony/Dyson Child Bridges (zero touch to TELUS/Alarm.com)..."
CONFIG_FILE="$CONFIG_FILE" node -e '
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
    cfg.platforms.push({ name: "Config", port: 8581, platform: "config" });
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

  fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + "\n", { mode: 0o600 });
})();
'
chmod 600 "$CONFIG_FILE" 2>/dev/null || true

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
echo "  - TELUS Security: Child Bridge QR in Homebridge UI -> Plugins -> TELUS Security -> Bridge Settings"
echo "  - Sony Bravia TVs: Pair PIN & discover more TVs at http://localhost:8999 (then Apple Home -> + -> Add Accessory -> More Options)"
echo "  - Dyson Wi-Fi Fan/Purifier: Generate 2FA device credentials once at http://localhost:48000"
