'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { WhirlpoolClient } = require('./lib/whirlpool-client');

const PLUGIN_NAME = 'homebridge-whirlpool-laundry';
const PLATFORM_NAME = 'WhirlpoolLaundryPlatform';
const COMPLETE_PULSE_MS = 15_000;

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

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

class WhirlpoolLaundryPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = new Map();
    this.completeTimers = new Map();
    this.wasRunningByKey = new Map();
    this.pollTimer = null;
    this.webServer = null;

    if (!config || !api) return;

    this.pairingPort = Number(config.pairingPort) || 48001;
    this.pollInterval = Math.max(15_000, Number(config.pollInterval) || 60_000);
    this.enableDoorSensor = config.enableDoorSensor !== false;
    this.enableCycleCompleteAlert = config.enableCycleCompleteAlert !== false;
    this.enableDrumLight = config.enableDrumLight !== false;

    const persistDir = path.join(api.user.storagePath(), 'plugin-persist', PLUGIN_NAME);
    this.client = new WhirlpoolClient({
      persistDir,
      brand: config.brand || 'whirlpool',
      region: config.region || 'US',
      log
    });
    this.client.onStateChange = () => this._syncAllToHomeKit();

    api.on('didFinishLaunching', () => {
      this._startWebServer();
      void this._boot();
    });

    api.on('shutdown', () => {
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.webServer) {
        try { this.webServer.close(); } catch {}
      }
      for (const t of this.completeTimers.values()) clearTimeout(t);
      void this.client.disconnect();
    });
  }

  configureAccessory(accessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  async _boot() {
    if (!this.client.hasCredentials() && this.config.email && this.config.password) {
      try {
        await this.client.authenticateWithCredentials({
          email: this.config.email,
          password: this.config.password,
          brand: this.config.brand,
          region: this.config.region
        });
      } catch (err) {
        this.log.warn(`[Whirlpool] Configured credentials sign-in warning (${err.message || err}).`);
      }
    }

    if (this.client.hasCredentials()) {
      try {
        const list = await this.client.discoverAppliances();
        this.log.info(`[Whirlpool] Discovered ${list.length} laundry appliance(s).`);
        this._syncAllToHomeKit();
      } catch (err) {
        this.log.warn(`[Whirlpool] Could not connect on startup (${err.message || err}). Visit http://localhost:${this.pairingPort}/pair on this computer if re-pairing is needed.`);
      }
    } else {
      this.log.info(`[Whirlpool] Pairing required — configure credentials in Homebridge UI Settings or open http://localhost:${this.pairingPort}/pair on this computer to pair your Washer & Dryer.`);
    }

    this.pollTimer = setInterval(() => {
      if (this.client.hasCredentials()) {
        this.client.refreshAllStates().catch(err => {
          this.log.debug?.(`[Whirlpool] Background poll warning: ${err.message || err}`);
        });
      }
    }, this.pollInterval);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _syncAllToHomeKit() {
    if (!this.api) return;
    const { Service, Characteristic, Categories } = this.api.hap;
    const activeUuids = new Set();

    for (const item of this.client.appliances.values()) {
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${item.said}:${item.kind}`);
      activeUuids.add(uuid);

      let accessory = this.cachedAccessories.get(uuid);
      const isNew = !accessory;
      if (!accessory) {
        accessory = new this.api.platformAccessory(item.name, uuid, Categories.OTHER);
        this.cachedAccessories.set(uuid, accessory);
      }

      accessory.context.applianceId = item.id;
      accessory.context.said = item.said;
      accessory.context.kind = item.kind;

      const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
      info
        .setCharacteristic(Characteristic.Manufacturer, (this.client.brand || 'Whirlpool').replace(/^./, c => c.toUpperCase()))
        .setCharacteristic(Characteristic.Model, item.modelNumber || (item.kind === 'dryer' ? 'Smart Dryer' : 'Smart Washer'))
        .setCharacteristic(Characteristic.SerialNumber, item.serialNumber || item.said);

      // 1. Primary Valve service (shows Running / Idle + live countdown timer in Apple Home)
      let valve = accessory.getService(Service.Valve);
      if (!valve) {
        valve = accessory.addService(Service.Valve, item.name, item.kind);
      }
      valve.setPrimaryService(true);
      valve.setCharacteristic(Characteristic.ValveType, Characteristic.ValveType.GENERIC_VALVE);
      valve.getCharacteristic(Characteristic.RemainingDuration).setProps({
        minValue: 0,
        maxValue: 36000,
        minStep: 1
      });

      const st = item.state || {};
      const activeVal = st.isRunning ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE;
      const inUseVal = st.isRunning ? Characteristic.InUse.IN_USE : Characteristic.InUse.NOT_IN_USE;
      const remSec = Math.max(0, Math.min(36000, Number(st.timeRemainingSec) || 0));

      valve.updateCharacteristic(Characteristic.Active, activeVal);
      valve.updateCharacteristic(Characteristic.InUse, inUseVal);
      valve.updateCharacteristic(Characteristic.RemainingDuration, remSec);
      valve.updateCharacteristic(
        Characteristic.StatusFault,
        st.online === false ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT
      );

      valve.getCharacteristic(Characteristic.Active).removeAllListeners('set').on('set', (_val, cb) => {
        setTimeout(() => {
          valve.updateCharacteristic(Characteristic.Active, st.isRunning ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE);
        }, 250);
        cb(null);
      });

      // 2. Door Open / Closed Contact Sensor
      let doorSvc = accessory.getServiceById(Service.ContactSensor, 'DoorSensor');
      if (this.enableDoorSensor) {
        if (!doorSvc) {
          doorSvc = accessory.addService(Service.ContactSensor, `${item.name} Door`, 'DoorSensor');
        }
        doorSvc.updateCharacteristic(
          Characteristic.ContactSensorState,
          st.doorOpen
            ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
            : Characteristic.ContactSensorState.CONTACT_DETECTED
        );
      } else if (doorSvc) {
        accessory.removeService(doorSvc);
      }

      // 3. Cycle Complete Alert Sensor (pulses on running -> complete transition)
      let doneSvc = accessory.getServiceById(Service.MotionSensor, 'CycleComplete');
      if (this.enableCycleCompleteAlert) {
        if (!doneSvc) {
          doneSvc = accessory.addService(Service.MotionSensor, `${item.name} Cycle Complete`, 'CycleComplete');
          doneSvc.updateCharacteristic(Characteristic.MotionDetected, false);
        }
        const prevRunning = this.wasRunningByKey.get(item.id) === true;
        if (st.isRunning || st.isPaused) {
          this.wasRunningByKey.set(item.id, true);
        } else if (st.isComplete && prevRunning) {
          this.wasRunningByKey.set(item.id, false);
          this._pulseCycleComplete(item.id, doneSvc, item.name);
        } else if (!st.isRunning && !st.isPaused && !st.isComplete) {
          this.wasRunningByKey.set(item.id, false);
        }
      } else if (doneSvc) {
        accessory.removeService(doneSvc);
      }

      // 4. Optional Dryer Drum Light
      let lightSvc = accessory.getServiceById(Service.Lightbulb, 'DrumLight');
      if (item.kind === 'dryer' && this.enableDrumLight && st.supportsDrumLight && item.backend === 'http') {
        if (!lightSvc) {
          lightSvc = accessory.addService(Service.Lightbulb, `${item.name} Drum Light`, 'DrumLight');
        }
        lightSvc.updateCharacteristic(Characteristic.On, Boolean(st.drumLightOn));
        lightSvc.getCharacteristic(Characteristic.On).removeAllListeners('set').on('set', (value, cb) => {
          this.client.setDrumLight(item.said, Boolean(value))
            .then(() => cb(null))
            .catch(err => cb(err));
        });
      } else if (lightSvc) {
        accessory.removeService(lightSvc);
      }

      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
    }

    if (this.client.appliances.size > 0) {
      const stale = [];
      for (const [uuid, acc] of this.cachedAccessories.entries()) {
        if (!activeUuids.has(uuid)) {
          stale.push(acc);
          this.cachedAccessories.delete(uuid);
        }
      }
      if (stale.length > 0) {
        try {
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
          this.log.info(`[Whirlpool] Pruned ${stale.length} removed appliance accessory(ies) from Apple Home.`);
        } catch {}
      }
    }
  }

  _pulseCycleComplete(key, motionService, label) {
    const { Characteristic } = this.api.hap;
    this.log.info(`[Whirlpool] "${label}" cycle finished — triggering Apple Home Cycle Complete notification.`);
    motionService.updateCharacteristic(Characteristic.MotionDetected, true);
    const prev = this.completeTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.completeTimers.delete(key);
      motionService.updateCharacteristic(Characteristic.MotionDetected, false);
    }, COMPLETE_PULSE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.completeTimers.set(key, timer);
  }

  _removeAllAccessories() {
    if (!this.api || !this.cachedAccessories.size) return;
    const all = Array.from(this.cachedAccessories.values());
    this.cachedAccessories.clear();
    try {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, all);
    } catch {}
  }

  _statusPayload() {
    return {
      success: true,
      paired: this.client.hasCredentials(),
      account: this.client.getAccountSummary(),
      appliances: Array.from(this.client.appliances.values())
    };
  }

  _startWebServer() {
    if (this.webServer) return;
    const webDir = path.join(__dirname, 'web');
    const port = this.pairingPort;

    const sendJson = (res, code, obj) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(JSON.stringify(obj));
    };

    const serveStatic = (res, fileName, contentType) => {
      try {
        const content = fs.readFileSync(path.join(webDir, fileName));
        res.writeHead(200, {
          'Content-Type': `${contentType}; charset=utf-8`,
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(content);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      }
    };

    this.webServer = http.createServer((req, res) => {
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHostHeader(req.headers.host, port)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: localhost access only.');
        return;
      }
      if (req.method === 'POST' && !isAllowedOrigin(req.headers.origin, port)) {
        return sendJson(res, 403, { success: false, message: 'Cross-origin request blocked.' });
      }

      let pathname = '/';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname || '/';
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad request');
        return;
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/discover')) {
        res.writeHead(302, { Location: '/pair' });
        res.end();
        return;
      }
      if (req.method === 'GET' && pathname === '/pair') {
        return serveStatic(res, 'pairing.html', 'text/html');
      }
      if (req.method === 'GET' && pathname === '/web/ui.css') {
        return serveStatic(res, 'ui.css', 'text/css');
      }
      if (req.method === 'GET' && pathname === '/web/pairing.js') {
        return serveStatic(res, 'pairing.js', 'application/javascript');
      }
      if (req.method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, this._statusPayload());
      }

      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => {
          body += chunk;
          if (body.length > 16384) req.destroy();
        });
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            if (pathname === '/api/pair') {
              const { email, password, brand, region } = payload;
              if (!email || !password) {
                return sendJson(res, 400, { success: false, message: 'Email and password are required.' });
              }
              await this.client.authenticateWithCredentials({ email, password, brand, region });
              await this.client.discoverAppliances();
              this._syncAllToHomeKit();
              return sendJson(res, 200, this._statusPayload());
            }
            if (pathname === '/api/rescan') {
              await this.client.discoverAppliances();
              this._syncAllToHomeKit();
              return sendJson(res, 200, this._statusPayload());
            }
            if (pathname === '/api/refresh') {
              if (this.client.hasCredentials()) {
                await this.client.refreshAllStates();
              }
              return sendJson(res, 200, this._statusPayload());
            }
            if (pathname === '/api/unpair') {
              this.client.resetPairing();
              this._removeAllAccessories();
              return sendJson(res, 200, this._statusPayload());
            }
            return sendJson(res, 404, { success: false, message: 'Unknown endpoint' });
          } catch (err) {
            return sendJson(res, 400, { success: false, message: err.message || 'Request failed' });
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });

    this.webServer.on('error', err => {
      this.log.warn(`[Whirlpool] Pairing web server error on 127.0.0.1:${port}: ${err.message || err}`);
    });

    this.webServer.listen(port, '127.0.0.1', () => {
      this.log.info(`[Whirlpool] Localhost-only Pairing UI active at http://localhost:${port}/pair`);
    });
  }
}

module.exports = api => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, WhirlpoolLaundryPlatform);
};
module.exports.WhirlpoolLaundryPlatform = WhirlpoolLaundryPlatform;
module.exports.isLoopbackHostHeader = isLoopbackHostHeader;
module.exports.isAllowedOrigin = isAllowedOrigin;
