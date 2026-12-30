'use strict';

const http = require('node:http');
const path = require('node:path');
const { ComputerManager } = require('./lib/computer-manager');

const PLUGIN_NAME = 'homebridge-computer-control';
const PLATFORM_NAME = 'ComputerControlPlatform';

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

class ComputerControlPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = new Map();
    this.pollTimer = null;
    this.webServer = null;

    if (!config || !api) return;

    this.pairingPort = Number(config.pairingPort) || 48004;
    this.pollInterval = Math.max(5_000, Number(config.pollInterval) || 15_000);
    this.enableOccupancySensor = config.enableOccupancySensor !== false;

    const storageDir = api.user.storagePath();
    const persistDir = path.join(storageDir, 'plugin-persist', PLUGIN_NAME);
    this.manager = new ComputerManager({
      storageDir,
      persistDir,
      config: this.config,
      log
    });

    api.on('didFinishLaunching', () => {
      this._startWebServer();
      void this._boot();
    });

    api.on('shutdown', () => {
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.webServer) {
        try { this.webServer.close(); } catch {}
      }
    });
  }

  configureAccessory(accessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  async _boot() {
    try {
      await this.manager.refreshStates();
      this.manager.savePersisted();
      this._syncToHomeKit();
      const summary = this.manager.listComputers()
        .map(c => `${c.name}: ${c.online ? 'Awake' : 'Asleep'}${c.ip ? ` (${c.ip})` : ''}`)
        .join(' | ');
      this.log.info(`[Computers] Apple Home tiles ready — ${summary}`);
    } catch (err) {
      this.log.warn(`[Computers] Initial discovery warning: ${err.message || err}`);
    }

    this.pollTimer = setInterval(() => {
      this.manager.refreshStates()
        .then(() => this._syncToHomeKit())
        .catch(err => this.log.debug?.(`[Computers] Poll warning: ${err.message || err}`));
    }, this.pollInterval);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _syncToHomeKit() {
    if (!this.api) return;
    const { Service, Characteristic, Categories } = this.api.hap;
    const activeUuids = new Set();

    for (const comp of this.manager.listComputers()) {
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${comp.id}`);
      activeUuids.add(uuid);

      let accessory = this.cachedAccessories.get(uuid);
      const isNew = !accessory;
      if (!accessory) {
        accessory = new this.api.platformAccessory(comp.name, uuid, Categories.SWITCH);
        this.cachedAccessories.set(uuid, accessory);
      }

      accessory.displayName = comp.name;
      accessory.context.computerId = comp.id;

      const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
      info
        .setCharacteristic(Characteristic.Manufacturer, comp.manufacturer)
        .setCharacteristic(Characteristic.Model, comp.model)
        .setCharacteristic(Characteristic.SerialNumber, comp.mac || comp.hostname || comp.id.toUpperCase());

      // 1. Primary Switch Tile (On = Awake, Off = Asleep; Tap On = Wake-on-LAN, Tap Off = Lock/Sleep)
      let sw = accessory.getService(Service.Switch);
      if (!sw) {
        sw = accessory.addService(Service.Switch, comp.name);
      }
      sw.setPrimaryService(true);
      sw.updateCharacteristic(Characteristic.On, Boolean(comp.online));

      sw.getCharacteristic(Characteristic.On)
        .removeAllListeners('set')
        .on('set', (value, cb) => {
          const desired = Boolean(value);
          this.manager.setDesiredPowerState(comp.id, desired)
            .then(res => {
              setTimeout(() => {
                sw.updateCharacteristic(Characteristic.On, Boolean(res.online));
              }, 300);
              cb(null);
            })
            .catch(() => {
              setTimeout(() => {
                sw.updateCharacteristic(Characteristic.On, Boolean(comp.online));
              }, 300);
              cb(null);
            });
        });

      // 2. Companion Occupancy Sensor (MacBook Pro Active / Windows PC Active)
      let occ = accessory.getServiceById(Service.OccupancySensor, 'ActiveSensor');
      if (this.enableOccupancySensor) {
        if (!occ) {
          occ = accessory.addService(Service.OccupancySensor, `${comp.name} Active`, 'ActiveSensor');
        }
        occ.updateCharacteristic(
          Characteristic.OccupancyDetected,
          comp.online
            ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
            : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED
        );
      } else if (occ) {
        accessory.removeService(occ);
      }

      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
    }

    const stale = [];
    for (const [uuid, acc] of this.cachedAccessories.entries()) {
      if (!activeUuids.has(uuid)) {
        stale.push(acc);
        this.cachedAccessories.delete(uuid);
      }
    }
    if (stale.length) {
      try { this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale); } catch {}
    }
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
        res.end(PORTAL_HTML);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          offAction: this.manager.offAction,
          computers: this.manager.listComputers()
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

        if (pathname === '/api/refresh') {
          await this.manager.refreshStates();
          this._syncToHomeKit();
          res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, offAction: this.manager.offAction, computers: this.manager.listComputers() }));
          return;
        }

        if (pathname === '/api/save') {
          try {
            if (body.macbook) this.manager.updateComputerDetails('macbook', { ...body.macbook, offAction: body.offAction });
            if (body.windows) this.manager.updateComputerDetails('windows', { ...body.windows, offAction: body.offAction });
            await this.manager.refreshStates();
            this._syncToHomeKit();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, offAction: this.manager.offAction, computers: this.manager.listComputers() }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/wake') {
          try {
            await this.manager.setDesiredPowerState(String(body.id || ''), true);
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }
      }

      res.writeHead(404, { ...secHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });

    srv.on('error', err => {
      this.log.warn(`[Computers] Local status portal could not bind 127.0.0.1:${port} (${err.message || err})`);
    });
    srv.listen(port, '127.0.0.1', () => {
      this.webServer = srv;
      this.log.info(`[Computers] Localhost status & Wake-on-LAN portal active at http://localhost:${port}/pair`);
    });
  }
}

const PORTAL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>MacBook Pro &amp; Windows PC · Apple Home</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b1120;color:#f8fafc;margin:0;padding:28px 16px}
    .wrap{max-width:880px;margin:0 auto}
    .hero{background:linear-gradient(135deg,#0f172a 0%,#1d4ed8 60%,#0284c7 100%);border-radius:20px;padding:26px;margin-bottom:18px;box-shadow:0 12px 32px rgba(2,132,199,.25)}
    .badge{display:inline-block;background:rgba(255,255,255,.16);padding:5px 12px;border-radius:99px;font-size:12px;font-weight:700}
    h1{margin:10px 0 6px;font-size:26px}
    .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px;margin-bottom:16px}
    .card{background:#141c2f;border:1px solid #26324d;border-radius:18px;padding:20px}
    .pill{display:inline-block;padding:4px 10px;border-radius:99px;font-size:12px;font-weight:700}
    .pill.on{background:#065f46;color:#6ee7b7}
    .pill.off{background:#334155;color:#cbd5e1}
    label{display:block;font-size:11.5px;font-weight:700;text-transform:uppercase;color:#94a3b8;margin:10px 0 4px}
    input,select{width:100%;box-sizing:border-box;background:#0b1120;border:1px solid #334155;color:#f8fafc;border-radius:10px;padding:10px 12px;font-size:14px}
    button{background:linear-gradient(135deg,#2563eb,#0284c7);color:#fff;border:none;border-radius:10px;padding:10px 16px;font-weight:700;font-size:14px;cursor:pointer;margin-top:12px}
    button.sec{background:#1e293b;border:1px solid #334155;margin-left:8px}
    #msg{margin-top:12px;font-size:14px;color:#38bdf8}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <span class="badge">COMPUTERS CHILD BRIDGE · AUTO-DISCOVERED · 127.0.0.1 ONLY</span>
      <h1>MacBook Pro &amp; Windows PC → Apple Home</h1>
      <p style="margin:0;opacity:.92;font-size:14.5px">Live Awake/Asleep tiles, Occupancy Sensors for desk/fan automations, Wake-on-LAN, and safe Lock/Sleep controls. Scan the <b>Computers Bridge</b> QR code in <code>http://localhost:8581</code> &rarr; <b>Plugins</b> &rarr; <b>Bridge Settings</b>.</p>
    </div>
    <div class="cards" id="cards"></div>
    <div class="card">
      <label>When Tapping OFF on the Active Local Computer in Apple Home</label>
      <select id="off-action">
        <option value="lock">Lock Screen / Sleep Display (Safe — keeps Homebridge &amp; Standby Valve running)</option>
        <option value="sleep">Put Computer to Sleep</option>
        <option value="none">Read-Only Status + Wake-on-LAN Only</option>
      </select>
      <div>
        <button id="btn-save">Save Settings</button>
        <button class="sec" id="btn-refresh">Refresh Live Status</button>
      </div>
      <div id="msg"></div>
    </div>
  </div>
  <script>
    const $ = id => document.getElementById(id);
    const esc = s => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
    function render(j) {
      if (!j || !j.ok) return;
      $('off-action').value = j.offAction || 'lock';
      $('cards').innerHTML = (j.computers || []).map(c => {
        const st = c.online ? '<span class="pill on">AWAKE / ONLINE</span>' : '<span class="pill off">ASLEEP / OFFLINE</span>';
        const hostNote = c.isLocalHost ? ' · This Computer' : '';
        return '<div class="card">' +
          '<div style="display:flex;justify-content:space-between;align-items:center">' +
            '<b style="font-size:18px">' + esc(c.name) + '</b>' + st +
          '</div>' +
          '<div style="font-size:13px;color:#94a3b8;margin-top:4px">' + esc(c.model + hostNote) + '</div>' +
          '<label>IPv4 Address</label><input id="ip-' + c.id + '" value="' + esc(c.ip) + '" placeholder="Auto-discovered"/>' +
          '<label>MAC Address (Wake-on-LAN)</label><input id="mac-' + c.id + '" value="' + esc(c.mac) + '" placeholder="Auto-discovered when awake"/>' +
          (c.mac && !c.online ? '<button class="sec" style="margin-left:0" onclick="wake(\\'' + c.id + '\\')">Send Wake-on-LAN</button>' : '') +
        '</div>';
      }).join('');
    }
    window.wake = async id => {
      const r = await fetch('/api/wake', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
      const j = await r.json();
      $('msg').textContent = j.ok ? 'Sent Wake-on-LAN magic packet!' : ('Error: ' + j.error);
    };
    $('btn-save').onclick = async () => {
      const r = await fetch('/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          offAction: $('off-action').value,
          macbook: { ip: $('ip-macbook').value, mac: $('mac-macbook').value },
          windows: { ip: $('ip-windows').value, mac: $('mac-windows').value }
        })
      });
      const j = await r.json();
      if (!j.ok) { $('msg').textContent = 'Error: ' + j.error; return; }
      render(j);
      $('msg').textContent = 'Saved and synced to Apple Home!';
    };
    $('btn-refresh').onclick = async () => {
      const r = await fetch('/api/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      render(await r.json());
      $('msg').textContent = 'Refreshed live LAN status.';
    };
    fetch('/api/status').then(r => r.json()).then(render);
  </script>
</body>
</html>`;

function registerPlugin(api) {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, ComputerControlPlatform);
}

registerPlugin.ComputerControlPlatform = ComputerControlPlatform;
registerPlugin.isLoopbackAddress = isLoopbackAddress;
registerPlugin.isLoopbackHostHeader = isLoopbackHostHeader;
registerPlugin.isAllowedOrigin = isAllowedOrigin;

module.exports = registerPlugin;
