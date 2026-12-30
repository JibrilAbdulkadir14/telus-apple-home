'use strict';

const http = require('node:http');
const path = require('node:path');
const { PelotonClient } = require('./lib/peloton-client');

const PLUGIN_NAME = 'homebridge-peloton-bike';
const PLATFORM_NAME = 'PelotonBikePlatform';
const COMPLETE_PULSE_MS = 15_000;

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function isLoopbackHostHeader(hostHeader, port) {
  if (!hostHeader) return false;
  const h = String(hostHeader).trim().toLowerCase();
  return (
    h === `localhost:${port}` ||
    h === `127.0.0.1:${port}` ||
    h === `[::1]:${port}` ||
    h === 'localhost' ||
    h === '127.0.0.1'
  );
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader) return true;
  const o = String(originHeader).trim().toLowerCase();
  return (
    o === `http://localhost:${port}` ||
    o === `http://127.0.0.1:${port}` ||
    o === `http://[::1]:${port}`
  );
}

class PelotonBikePlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = new Map();
    this.pollTimer = null;
    this.cooldownTimer = null;
    this.completeTimer = null;
    this.cooldownActiveUntil = 0;
    this.lastActiveWorkoutId = null;
    this.webServer = null;

    if (!config || !api) return;

    this.accessoryName = String(config.name || 'Peloton Bike').trim() || 'Peloton Bike';
    this.pairingPort = Number(config.pairingPort) || 48003;
    this.pollInterval = Math.max(20_000, Number(config.pollInterval) || 45_000);
    this.cooldownMinutes = Math.max(0, Math.min(30, Number(config.cooldownMinutes ?? 2)));
    this.cyclingOnly = Boolean(config.cyclingOnly);
    this.enableWorkoutCompleteAlert = config.enableWorkoutCompleteAlert !== false;

    const persistDir = path.join(api.user.storagePath(), 'plugin-persist', PLUGIN_NAME);
    this.client = new PelotonClient({
      persistDir,
      cyclingOnly: this.cyclingOnly,
      log
    });
    this.client.onStateChange = () => this._syncToHomeKit();

    api.on('didFinishLaunching', () => {
      this._startWebServer();
      void this._boot();
    });

    api.on('shutdown', () => {
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
      if (this.completeTimer) clearTimeout(this.completeTimer);
      if (this.webServer) {
        try { this.webServer.close(); } catch {}
      }
    });
  }

  configureAccessory(accessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  async _boot() {
    if (!this.client.hasCredentials()) {
      if (this.config.accessToken) {
        try {
          await this.client.pairWithTokens({
            accessToken: this.config.accessToken,
            refreshToken: this.config.refreshToken || ''
          });
        } catch (err) {
          this.log.warn(`[Peloton] Configured token sign-in warning (${err.message || err}).`);
        }
      } else if (this.config.username && this.config.password) {
        try {
          await this.client.loginWithPassword(this.config.username, this.config.password);
        } catch (err) {
          this.log.warn(`[Peloton] Configured password sign-in warning (${err.message || err}).`);
        }
      }
    }

    if (this.client.hasCredentials()) {
      try {
        const st = await this.client.refreshWorkoutState();
        this.log.info(`[Peloton] Connected as "${this.client.profile?.username || 'Rider'}" (status=${st.status}).`);
        this._syncToHomeKit();
      } catch (err) {
        this.log.warn(`[Peloton] Startup check warning (${err.message || err}). Visit http://localhost:${this.pairingPort}/pair if re-pairing is needed.`);
      }
    } else {
      this.log.info(`[Peloton] Pairing required — configure credentials in Homebridge UI Settings or open http://localhost:${this.pairingPort}/pair on this computer to link your Peloton Bike.`);
    }

    this.pollTimer = setInterval(() => {
      if (this.client.hasCredentials()) {
        this.client.refreshWorkoutState().catch(err => {
          this.log.debug?.(`[Peloton] Poll warning: ${err.message || err}`);
        });
      }
    }, this.pollInterval);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _syncToHomeKit() {
    if (!this.api || !this.client.hasCredentials()) return;
    const { Service, Characteristic, Categories } = this.api.hap;
    const userId = this.client.profile?.userId || 'default';
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${userId}`);

    let accessory = this.cachedAccessories.get(uuid);
    const isNew = !accessory;
    if (!accessory) {
      accessory = new this.api.platformAccessory(this.accessoryName, uuid, Categories.SENSOR);
      this.cachedAccessories.set(uuid, accessory);
    }

    const st = this.client.latestState || {};
    const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Peloton Interactive')
      .setCharacteristic(Characteristic.Model, 'Peloton Bike')
      .setCharacteristic(Characteristic.SerialNumber, String(userId).slice(0, 32));

    // 1. Primary Workout Active Occupancy Sensor (triggers Dyson Fan / Lights automatically!)
    let occSvc = accessory.getService(Service.OccupancySensor);
    if (!occSvc) {
      occSvc = accessory.addService(Service.OccupancySensor, `${this.accessoryName} Active`);
    }
    occSvc.setPrimaryService(true);

    let finishedJustNow = false;
    if (st.isRunning && st.workoutId) {
      if (this.lastActiveWorkoutId !== st.workoutId) {
        this.log.info(`[Peloton] Ride started: "${st.title}"${st.instructor ? ` with ${st.instructor}` : ''} — activating Apple Home Occupancy!`);
      }
      this.lastActiveWorkoutId = st.workoutId;
      if (this.cooldownTimer) {
        clearTimeout(this.cooldownTimer);
        this.cooldownTimer = null;
      }
      this.cooldownActiveUntil = Date.now() + this.cooldownMinutes * 60_000;
    } else if (this.lastActiveWorkoutId) {
      finishedJustNow = true;
      this.lastActiveWorkoutId = null;
      const holdMs = this.cooldownMinutes * 60_000;
      if (holdMs > 0) {
        this.cooldownActiveUntil = Date.now() + holdMs;
        if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
        this.cooldownTimer = setTimeout(() => {
          this.cooldownTimer = null;
          this.cooldownActiveUntil = 0;
          this._syncToHomeKit();
        }, holdMs + 250);
        if (typeof this.cooldownTimer.unref === 'function') this.cooldownTimer.unref();
      } else {
        this.cooldownActiveUntil = 0;
      }
    }

    const occupied = Boolean(st.isRunning || Date.now() < this.cooldownActiveUntil);
    occSvc.updateCharacteristic(
      Characteristic.OccupancyDetected,
      occupied
        ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
        : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED
    );

    // 2. Optional Ride Complete Pulse Sensor
    let doneSvc = accessory.getServiceById(Service.MotionSensor, 'RideComplete');
    if (this.enableWorkoutCompleteAlert) {
      if (!doneSvc) {
        doneSvc = accessory.addService(Service.MotionSensor, `${this.accessoryName} Ride Complete`, 'RideComplete');
        doneSvc.updateCharacteristic(Characteristic.MotionDetected, false);
      }
      if (finishedJustNow) {
        this.log.info(`[Peloton] Ride completed ("${st.title || 'Workout'}") — pulsing Ride Complete sensor.`);
        doneSvc.updateCharacteristic(Characteristic.MotionDetected, true);
        if (this.completeTimer) clearTimeout(this.completeTimer);
        this.completeTimer = setTimeout(() => {
          this.completeTimer = null;
          doneSvc.updateCharacteristic(Characteristic.MotionDetected, false);
        }, COMPLETE_PULSE_MS);
        if (typeof this.completeTimer.unref === 'function') this.completeTimer.unref();
      }
    } else if (doneSvc) {
      accessory.removeService(doneSvc);
    }

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  _removeAllAccessories() {
    if (!this.api || !this.cachedAccessories.size) return;
    const all = Array.from(this.cachedAccessories.values());
    this.cachedAccessories.clear();
    try {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, all);
    } catch {}
  }

  _startWebServer() {
    const port = this.pairingPort;
    const srv = http.createServer(async (req, res) => {
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHostHeader(req.headers.host, port)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: localhost access only.');
        return;
      }
      if (req.method === 'POST' && !isAllowedOrigin(req.headers.origin, port)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Cross-origin request blocked.' }));
        return;
      }

      const secHeaders = {
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
      };

      let pathname = '/';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {}

      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(302, { ...secHeaders, Location: '/pair' });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/pair') {
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'text/html; charset=utf-8' });
        res.end(PAIRING_HTML);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          paired: this.client.hasCredentials(),
          profile: this.client.profile,
          state: this.client.latestState,
          cooldownMinutes: this.cooldownMinutes
        }));
        return;
      }

      if (req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 16384) {
            req.destroy();
            return;
          }
        }
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch {}

        if (pathname === '/api/pair') {
          try {
            let result;
            if (body.mode === 'token') {
              result = await this.client.pairWithTokens({
                accessToken: body.accessToken,
                refreshToken: body.refreshToken,
                sessionId: body.sessionId
              });
            } else {
              result = await this.client.loginWithPassword(body.username, body.password);
            }
            this._syncToHomeKit();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, paired: true, ...result }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/refresh') {
          try {
            const state = await this.client.refreshWorkoutState();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, paired: true, profile: this.client.profile, state }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/unpair') {
          this.client.unpair();
          this._removeAllAccessories();
          res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, paired: false }));
          return;
        }
      }

      res.writeHead(404, { ...secHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });

    srv.on('error', err => {
      this.log.warn(`[Peloton] Local pairing portal could not bind 127.0.0.1:${port} (${err.message || err})`);
    });
    srv.listen(port, '127.0.0.1', () => {
      this.webServer = srv;
      this.log.info(`[Peloton] Guided localhost pairing UI ready at http://localhost:${port}/pair`);
    });
  }
}

const PAIRING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Pairing &amp; Live Ride · Peloton Smart Bike</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b1020;color:#f8fafc;margin:0;padding:28px 16px}
    .wrap{max-width:860px;margin:0 auto}
    .hero{background:linear-gradient(135deg,#111827 0%,#7f1d1d 55%,#dc2626 100%);border-radius:20px;padding:26px;margin-bottom:18px;box-shadow:0 12px 32px rgba(220,38,38,.28)}
    .badge{display:inline-block;background:rgba(255,255,255,.15);padding:5px 11px;border-radius:99px;font-size:12px;font-weight:700}
    h1{margin:10px 0 6px;font-size:26px}
    .card{background:#141b2e;border:1px solid #26304a;border-radius:18px;padding:22px;margin-bottom:16px}
    .tabs{display:flex;gap:8px;margin-bottom:14px}
    .tab{background:#0f172a;color:#94a3b8;border:1px solid #26304a;border-radius:99px;padding:8px 16px;cursor:pointer;font-weight:700;font-size:13.5px}
    .tab.active{background:#dc2626;color:#fff;border-color:#dc2626}
    label{display:block;font-size:12px;font-weight:700;text-transform:uppercase;color:#94a3b8;margin:10px 0 5px}
    input{width:100%;box-sizing:border-box;background:#0b1020;border:1px solid #334155;color:#f8fafc;border-radius:10px;padding:11px 12px;font-size:14.5px}
    button.primary{background:linear-gradient(135deg,#dc2626,#ef4444);color:#fff;border:none;border-radius:11px;padding:11px 20px;font-weight:700;font-size:14.5px;cursor:pointer;margin-top:14px}
    button.ghost{background:transparent;color:#f87171;border:1px solid rgba(248,113,113,.35);border-radius:10px;padding:9px 14px;cursor:pointer;font-weight:600;margin-left:8px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-top:12px}
    .tile{background:#0f172a;border:1px solid #26304a;border-radius:12px;padding:12px}
    .tile b{display:block;font-size:16px;margin-top:4px}
    .hidden{display:none!important}
    #msg{margin-top:12px;font-size:14px;color:#38bdf8}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <span class="badge">PELOTON CHILD BRIDGE · AES-256-GCM VAULT · 127.0.0.1 ONLY</span>
      <h1>Peloton Smart Bike → Apple Home</h1>
      <p style="margin:0;opacity:.9;font-size:14.5px">Automatically activates an Apple Home Occupancy Sensor whenever you start a Peloton ride—perfect for turning your Dyson fan on when you start pedaling and off after cooldown.</p>
    </div>

    <div class="card hidden" id="live-card">
      <h2 style="margin:0 0 6px;font-size:18px" id="rider-title">Connected</h2>
      <div class="grid" id="live-grid"></div>
      <div style="margin-top:14px">
        <button class="primary" id="btn-refresh" style="margin-top:0">Refresh Live Status</button>
        <button class="ghost" id="btn-unpair">Unpair Account</button>
      </div>
    </div>

    <div class="card" id="pair-card">
      <div class="tabs">
        <button class="tab active" id="tab-pw">Peloton Email &amp; Password</button>
        <button class="tab" id="tab-tok">Bearer / Refresh Token (SSO / MFA)</button>
      </div>
      <div id="box-pw">
        <label>Peloton Email or Username</label>
        <input id="inp-user" type="text" autocomplete="username" placeholder="you@example.com"/>
        <label>Peloton Password</label>
        <input id="inp-pass" type="password" autocomplete="current-password" placeholder="••••••••••••"/>
        <button class="primary" id="btn-login">Pair Peloton Bike</button>
      </div>
      <div id="box-tok" class="hidden">
        <label>Bearer Access Token (from members.onepeloton.com)</label>
        <input id="inp-access" type="password" autocomplete="off" placeholder="eyJhbGciOi..."/>
        <label>Refresh Token (Optional — enables automatic 48h renewal)</label>
        <input id="inp-refresh" type="password" autocomplete="off" placeholder="Optional Auth0 refresh_token"/>
        <button class="primary" id="btn-token">Save Token &amp; Pair</button>
      </div>
      <div id="msg"></div>
    </div>
  </div>
  <script>
    const $ = id => document.getElementById(id);
    const msg = $('msg');
    $('tab-pw').onclick = () => { $('tab-pw').classList.add('active'); $('tab-tok').classList.remove('active'); $('box-pw').classList.remove('hidden'); $('box-tok').classList.add('hidden'); };
    $('tab-tok').onclick = () => { $('tab-tok').classList.add('active'); $('tab-pw').classList.remove('active'); $('box-tok').classList.remove('hidden'); $('box-pw').classList.add('hidden'); };

    function render(j) {
      if (j.paired) {
        $('live-card').classList.remove('hidden');
        const p = j.profile || {};
        const s = j.state || {};
        $('rider-title').textContent = 'Paired Rider: ' + (p.username || 'Peloton Member');
        $('live-grid').innerHTML = [
          ['Bike Status', s.isRunning ? 'RIDING NOW (Active)' : (s.status || 'Idle')],
          ['Latest Class', s.title || 'None yet'],
          ['Instructor', s.instructor || '—'],
          ['Output', s.totalOutputKj ? (s.totalOutputKj + ' kJ') : '—']
        ].map(([k, v]) => '<div class="tile"><small style="color:#94a3b8">' + k + '</small><b>' + v + '</b></div>').join('');
      } else {
        $('live-card').classList.add('hidden');
      }
    }

    async function load() {
      const r = await fetch('/api/status');
      render(await r.json());
    }

    $('btn-login').onclick = async () => {
      msg.textContent = 'Signing in to Peloton Auth0 & encrypting token vault...';
      const r = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'password', username: $('inp-user').value.trim(), password: $('inp-pass').value })
      });
      const j = await r.json();
      if (!j.ok) { msg.textContent = 'Error: ' + j.error; return; }
      $('inp-pass').value = '';
      msg.textContent = 'Peloton Bike paired! Scan the Peloton Smart Bike Bridge QR code in Homebridge UI -> Plugins -> Bridge Settings.';
      render(j);
    };

    $('btn-token').onclick = async () => {
      msg.textContent = 'Verifying token with api.onepeloton.com...';
      const r = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'token', accessToken: $('inp-access').value.trim(), refreshToken: $('inp-refresh').value.trim() })
      });
      const j = await r.json();
      if (!j.ok) { msg.textContent = 'Error: ' + j.error; return; }
      $('inp-access').value = '';
      $('inp-refresh').value = '';
      msg.textContent = 'Peloton Bike paired! Scan the Peloton Smart Bike Bridge QR code in Homebridge UI -> Plugins -> Bridge Settings.';
      render(j);
    };

    $('btn-refresh').onclick = async () => {
      const r = await fetch('/api/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json();
      if (j.ok) render(j);
    };

    $('btn-unpair').onclick = async () => {
      const r = await fetch('/api/unpair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      render(await r.json());
      msg.textContent = 'Peloton credentials cleared.';
    };

    load();
  </script>
</body>
</html>`;

function registerPlugin(api) {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, PelotonBikePlatform);
}

registerPlugin.PelotonBikePlatform = PelotonBikePlatform;
registerPlugin.isLoopbackAddress = isLoopbackAddress;
registerPlugin.isLoopbackHostHeader = isLoopbackHostHeader;
registerPlugin.isAllowedOrigin = isAllowedOrigin;

module.exports = registerPlugin;
