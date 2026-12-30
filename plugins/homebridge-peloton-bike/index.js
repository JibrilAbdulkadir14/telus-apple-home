'use strict';

const http = require('node:http');
const path = require('node:path');
const { PelotonClient } = require('./lib/peloton-client');
const {
  PELOTON_APPS,
  PelotonAdbController,
  PelotonScreenStreamingDelegate
} = require('./lib/peloton-adb');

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
    this.boundHandlers = new Set();
    this.cameraDelegates = new Map();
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
    this.enableAppButtons = config.enableAppButtons !== false;
    this.enableScreenTv = config.enableScreenTv !== false;
    this.enableScreenCamera = config.enableScreenCamera !== false;

    const persistDir = path.join(api.user.storagePath(), 'plugin-persist', PLUGIN_NAME);
    this.client = new PelotonClient({
      persistDir,
      cyclingOnly: this.cyclingOnly,
      log
    });
    this.client.onStateChange = () => this._syncToHomeKit();

    this.adb = new PelotonAdbController({
      vault: this.client.vault,
      log,
      initialHost: config.pelotonIp || '',
      initialPort: config.adbPort || 5555
    });

    api.on('didFinishLaunching', () => {
      this._startWebServer();
      void this._boot();
    });

    api.on('shutdown', () => {
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
      if (this.completeTimer) clearTimeout(this.completeTimer);
      for (const d of this.cameraDelegates.values()) {
        for (const sid of Array.from(d.ongoingSessions.keys())) {
          d._stopSession(sid);
        }
      }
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
      } catch (err) {
        this.log.warn(`[Peloton] Startup check warning (${err.message || err}). Visit http://localhost:${this.pairingPort}/pair if re-pairing is needed.`);
      }
    } else {
      this.log.info(`[Peloton] Cloud account optional — open http://localhost:${this.pairingPort}/pair to pair your Peloton account & Peloton touchscreen IP.`);
    }

    if (this.adb.isConfigured()) {
      try {
        const sc = await this.adb.refreshScreenStatus();
        this.log.info(`[Peloton] Touchscreen ADB target ${sc.host}:${sc.port} (${sc.online ? (sc.authorized ? 'connected' : 'awaiting screen Allow tap') : 'sleeping/offline'}).`);
      } catch (err) {
        this.log.debug?.(`[Peloton] Touchscreen startup check: ${err.message || err}`);
      }
    } else {
      this.log.info(`[Peloton] Entertainment & Live Screen ready — enter your Peloton tablet Wi-Fi IP at http://localhost:${this.pairingPort}/pair to enable Netflix, Disney+, YouTube & Live Screen.`);
    }

    this._syncToHomeKit();

    this.pollTimer = setInterval(() => {
      if (this.client.hasCredentials()) {
        this.client.refreshWorkoutState().catch(err => {
          this.log.debug?.(`[Peloton] Poll warning: ${err.message || err}`);
        });
      }
      if (this.adb.isConfigured()) {
        this.adb.refreshScreenStatus()
          .then(() => this._syncToHomeKit())
          .catch(err => {
            this.log.debug?.(`[Peloton] Screen poll warning: ${err.message || err}`);
          });
      }
    }, this.pollInterval);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  _upsertAccessory(uuid, displayName, category) {
    let accessory = this.cachedAccessories.get(uuid);
    const isNew = !accessory;
    if (!accessory) {
      accessory = new this.api.platformAccessory(displayName, uuid, category);
      this.cachedAccessories.set(uuid, accessory);
    }
    return { accessory, isNew };
  }

  _finalizeAccessory(accessory, isNew) {
    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  _syncRideSensorAccessory(activeUuids) {
    if (!this.client.hasCredentials()) return;
    const { Service, Characteristic, Categories } = this.api.hap;
    const userId = this.client.profile?.userId || 'default';
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${userId}`);
    activeUuids.add(uuid);

    const { accessory, isNew } = this._upsertAccessory(uuid, this.accessoryName, Categories.SENSOR);
    const st = this.client.latestState || {};
    const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Peloton Interactive')
      .setCharacteristic(Characteristic.Model, 'Peloton Bike')
      .setCharacteristic(Characteristic.SerialNumber, String(userId).slice(0, 32));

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

    this._finalizeAccessory(accessory, isNew);
  }

  _syncAppButtonAccessories(activeUuids) {
    if (!this.enableAppButtons) return;
    const { Service, Characteristic, Categories } = this.api.hap;

    for (const app of PELOTON_APPS) {
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:app:${app.id}`);
      activeUuids.add(uuid);

      const { accessory, isNew } = this._upsertAccessory(uuid, app.tileName, Categories.SWITCH);
      const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
      info
        .setCharacteristic(Characteristic.Manufacturer, 'Peloton Interactive')
        .setCharacteristic(Characteristic.Model, `Peloton Entertainment (${app.name})`)
        .setCharacteristic(Characteristic.SerialNumber, `PLTN-APP-${app.id.toUpperCase()}`);

      let sw = accessory.getService(Service.Switch);
      if (!sw) {
        sw = accessory.addService(Service.Switch, app.tileName);
      }
      sw.setPrimaryService(true);

      const isAppActive = Boolean(this.adb.online && this.adb.screenAwake && this.adb.activeAppId === app.id);
      sw.updateCharacteristic(Characteristic.On, isAppActive);

      const bindKey = `app:${uuid}`;
      if (!this.boundHandlers.has(bindKey)) {
        this.boundHandlers.add(bindKey);
        sw.getCharacteristic(Characteristic.On)
          .onGet(() => Boolean(this.adb.online && this.adb.screenAwake && this.adb.activeAppId === app.id))
          .onSet(async val => {
            const target = Boolean(val);
            if (target) {
              try {
                await this.adb.launchApp(app.id);
                this.log.info(`[Peloton] Launched ${app.name} on Peloton touchscreen.`);
                this._syncToHomeKit();
              } catch (err) {
                this.log.warn(`[Peloton] Could not launch ${app.name}: ${err.message || err}`);
                const t = setTimeout(() => {
                  sw.updateCharacteristic(Characteristic.On, false);
                }, 350);
                if (typeof t.unref === 'function') t.unref();
              }
            } else {
              try {
                await this.adb.setScreenPower(false);
                this.log.info(`[Peloton] Put Peloton touchscreen to sleep.`);
                this._syncToHomeKit();
              } catch (err) {
                this.log.warn(`[Peloton] Could not sleep Peloton touchscreen: ${err.message || err}`);
              }
            }
          });
      }

      this._finalizeAccessory(accessory, isNew);
    }
  }

  _syncScreenTvAccessory(activeUuids) {
    if (!this.enableScreenTv) return;
    const { Service, Characteristic, Categories } = this.api.hap;
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:screen:tv`);
    activeUuids.add(uuid);

    const tvName = 'Peloton Screen';
    const { accessory, isNew } = this._upsertAccessory(uuid, tvName, Categories.TELEVISION);
    const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Peloton Interactive')
      .setCharacteristic(Characteristic.Model, 'Peloton Touchscreen (ADB)')
      .setCharacteristic(Characteristic.SerialNumber, 'PLTN-SCREEN-TV');

    let tvSvc = accessory.getService(Service.Television);
    if (!tvSvc) {
      tvSvc = accessory.addService(Service.Television, tvName, 'PelotonScreenTV');
    }
    tvSvc.setPrimaryService(true);
    tvSvc.setCharacteristic(Characteristic.ConfiguredName, tvName);
    tvSvc.setCharacteristic(
      Characteristic.SleepDiscoveryMode,
      Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE
    );

    const activeApp = PELOTON_APPS.find(a => a.id === this.adb.activeAppId) || PELOTON_APPS[0];
    const isAwake = Boolean(this.adb.online && this.adb.screenAwake);
    tvSvc.updateCharacteristic(
      Characteristic.Active,
      isAwake ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE
    );
    tvSvc.updateCharacteristic(Characteristic.ActiveIdentifier, activeApp.inputId);

    for (const app of PELOTON_APPS) {
      const sub = `input-${app.id}`;
      let inSvc = accessory.getServiceById(Service.InputSource, sub);
      if (!inSvc) {
        inSvc = accessory.addService(Service.InputSource, app.name, sub);
        inSvc
          .setCharacteristic(Characteristic.Identifier, app.inputId)
          .setCharacteristic(Characteristic.ConfiguredName, app.name)
          .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
          .setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.APPLICATION)
          .setCharacteristic(Characteristic.CurrentVisibilityState, Characteristic.CurrentVisibilityState.SHOWN);
        tvSvc.addLinkedService(inSvc);
      }
    }

    let spkSvc = accessory.getService(Service.TelevisionSpeaker);
    if (!spkSvc) {
      spkSvc = accessory.addService(Service.TelevisionSpeaker, `${tvName} Volume`, 'PelotonSpeaker');
      spkSvc
        .setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE)
        .setCharacteristic(Characteristic.VolumeControlType, Characteristic.VolumeControlType.RELATIVE);
      tvSvc.addLinkedService(spkSvc);
    }

    const bindKey = `tv:${uuid}`;
    if (!this.boundHandlers.has(bindKey)) {
      this.boundHandlers.add(bindKey);

      tvSvc.getCharacteristic(Characteristic.Active)
        .onGet(() => (this.adb.online && this.adb.screenAwake)
          ? Characteristic.Active.ACTIVE
          : Characteristic.Active.INACTIVE)
        .onSet(async val => {
          const wantAwake = val === Characteristic.Active.ACTIVE || val === 1 || val === true;
          try {
            await this.adb.setScreenPower(wantAwake);
            this._syncToHomeKit();
          } catch (err) {
            this.log.warn(`[Peloton] Screen power warning: ${err.message || err}`);
          }
        });

      tvSvc.getCharacteristic(Characteristic.ActiveIdentifier)
        .onGet(() => (PELOTON_APPS.find(a => a.id === this.adb.activeAppId) || PELOTON_APPS[0]).inputId)
        .onSet(async id => {
          const app = PELOTON_APPS.find(a => a.inputId === Number(id));
          if (!app) return;
          try {
            await this.adb.launchApp(app.id);
            this.log.info(`[Peloton] Switched Peloton Screen input to ${app.name}.`);
            this._syncToHomeKit();
          } catch (err) {
            this.log.warn(`[Peloton] Could not switch input to ${app.name}: ${err.message || err}`);
          }
        });

      tvSvc.getCharacteristic(Characteristic.RemoteKey)
        .onSet(async key => {
          const RK = Characteristic.RemoteKey;
          const map = {
            [RK.ARROW_UP]: 'UP',
            [RK.ARROW_DOWN]: 'DOWN',
            [RK.ARROW_LEFT]: 'LEFT',
            [RK.ARROW_RIGHT]: 'RIGHT',
            [RK.SELECT]: 'SELECT',
            [RK.BACK]: 'BACK',
            [RK.EXIT]: 'HOME',
            [RK.PLAY_PAUSE]: 'PLAY_PAUSE',
            [RK.INFORMATION]: 'HOME'
          };
          const mapped = map[key];
          if (!mapped) return;
          try {
            await this.adb.sendKey(mapped);
          } catch (err) {
            this.log.debug?.(`[Peloton] Remote key warning: ${err.message || err}`);
          }
        });

      spkSvc.getCharacteristic(Characteristic.VolumeSelector)
        .onSet(async dir => {
          const isUp = dir === Characteristic.VolumeSelector.INCREMENT || dir === 0;
          try {
            await this.adb.sendKey(isUp ? 'VOLUME_UP' : 'VOLUME_DOWN');
          } catch (err) {
            this.log.debug?.(`[Peloton] Volume warning: ${err.message || err}`);
          }
        });

      spkSvc.getCharacteristic(Characteristic.Mute)
        .onGet(() => false)
        .onSet(async () => {
          try {
            await this.adb.sendKey('MUTE');
          } catch {}
        });
    }

    this._finalizeAccessory(accessory, isNew);
  }

  _syncScreenCameraAccessory(activeUuids) {
    if (!this.enableScreenCamera) return;
    const { Service, Characteristic, Categories } = this.api.hap;
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:screen:camera`);
    activeUuids.add(uuid);

    const camName = 'Peloton Live Screen';
    const { accessory, isNew } = this._upsertAccessory(uuid, camName, Categories.IP_CAMERA);
    const info = accessory.getService(Service.AccessoryInformation) || accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Peloton Interactive')
      .setCharacteristic(Characteristic.Model, 'Peloton Live Screen Stream')
      .setCharacteristic(Characteristic.SerialNumber, 'PLTN-SCREEN-CAM');

    if (!this.cameraDelegates.has(uuid)) {
      const delegate = new PelotonScreenStreamingDelegate({
        hap: this.api.hap,
        adb: this.adb,
        log: this.log
      });
      accessory.configureController(delegate.createController());
      this.cameraDelegates.set(uuid, delegate);
    }

    this._finalizeAccessory(accessory, isNew);
  }

  _syncToHomeKit() {
    if (!this.api) return;
    const activeUuids = new Set();

    this._syncRideSensorAccessory(activeUuids);
    this._syncAppButtonAccessories(activeUuids);
    this._syncScreenTvAccessory(activeUuids);
    this._syncScreenCameraAccessory(activeUuids);

    // Prune disabled or stale cached accessories
    const stale = [];
    for (const [uuid, acc] of this.cachedAccessories.entries()) {
      if (!activeUuids.has(uuid)) {
        stale.push(acc);
        this.cachedAccessories.delete(uuid);
        this.cameraDelegates.delete(uuid);
      }
    }
    if (stale.length) {
      try {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      } catch {}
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
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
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
          cooldownMinutes: this.cooldownMinutes,
          screen: this.adb.getStatus()
        }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/screen/snapshot') {
        try {
          const png = await this.adb.captureScreenshotPng();
          res.writeHead(200, { ...secHeaders, 'Content-Type': 'image/png' });
          res.end(png);
        } catch (err) {
          res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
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
            res.end(JSON.stringify({ ok: true, paired: true, ...result, screen: this.adb.getStatus() }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/refresh') {
          try {
            const state = this.client.hasCredentials() ? await this.client.refreshWorkoutState() : this.client.latestState;
            const screen = this.adb.isConfigured() ? await this.adb.refreshScreenStatus() : this.adb.getStatus();
            this._syncToHomeKit();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              ok: true,
              paired: this.client.hasCredentials(),
              profile: this.client.profile,
              state,
              screen
            }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/unpair') {
          this.client.unpair();
          this._syncToHomeKit();
          res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, paired: false, screen: this.adb.getStatus() }));
          return;
        }

        if (pathname === '/api/screen/config') {
          try {
            this.adb.saveConfig({ host: body.host, port: body.port });
            const screen = this.adb.isConfigured() ? await this.adb.refreshScreenStatus() : this.adb.getStatus();
            this._syncToHomeKit();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, screen }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/screen/usb-tcpip') {
          try {
            const output = this.adb.enableUsbTcpip(Number(body.port) || this.adb.port || 5555);
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, message: output, screen: this.adb.getStatus() }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/screen/launch') {
          try {
            const app = await this.adb.launchApp(String(body.appId || ''));
            this._syncToHomeKit();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, launched: app.name, screen: this.adb.getStatus() }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (pathname === '/api/screen/key') {
          try {
            await this.adb.sendKey(String(body.key || ''));
            this._syncToHomeKit();
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, screen: this.adb.getStatus() }));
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
      this.log.warn(`[Peloton] Local pairing portal could not bind 127.0.0.1:${port} (${err.message || err})`);
    });
    srv.listen(port, '127.0.0.1', () => {
      this.webServer = srv;
      this.log.info(`[Peloton] Guided localhost pairing & screen portal ready at http://localhost:${port}/pair`);
    });
  }
}

const PAIRING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Peloton Entertainment, Live Screen &amp; Ride Pairing</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b1020;color:#f8fafc;margin:0;padding:28px 16px}
    .wrap{max-width:920px;margin:0 auto}
    .hero{background:linear-gradient(135deg,#111827 0%,#7f1d1d 55%,#dc2626 100%);border-radius:20px;padding:26px;margin-bottom:18px;box-shadow:0 12px 32px rgba(220,38,38,.28)}
    .badge{display:inline-block;background:rgba(255,255,255,.15);padding:5px 11px;border-radius:99px;font-size:12px;font-weight:700}
    h1{margin:10px 0 6px;font-size:26px}
    h2{margin:0 0 8px;font-size:18.5px}
    .card{background:#141b2e;border:1px solid #26304a;border-radius:18px;padding:22px;margin-bottom:16px}
    .tabs{display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap}
    .tab{background:#0f172a;color:#94a3b8;border:1px solid #26304a;border-radius:99px;padding:8px 16px;cursor:pointer;font-weight:700;font-size:13.5px}
    .tab.active{background:#dc2626;color:#fff;border-color:#dc2626}
    label{display:block;font-size:12px;font-weight:700;text-transform:uppercase;color:#94a3b8;margin:10px 0 5px}
    input{width:100%;box-sizing:border-box;background:#0b1020;border:1px solid #334155;color:#f8fafc;border-radius:10px;padding:11px 12px;font-size:14.5px}
    .row{display:grid;grid-template-columns:2fr 1fr;gap:12px}
    button.primary{background:linear-gradient(135deg,#dc2626,#ef4444);color:#fff;border:none;border-radius:11px;padding:11px 18px;font-weight:700;font-size:14px;cursor:pointer;margin-top:12px}
    button.secondary{background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:10px;padding:10px 14px;font-weight:700;font-size:13.5px;cursor:pointer}
    button.appbtn{background:#0f172a;color:#f8fafc;border:1px solid #334155;border-radius:12px;padding:12px 14px;font-weight:700;font-size:14px;cursor:pointer;transition:border-color .15s}
    button.appbtn.active{border-color:#ef4444;background:#2a1219}
    button.ghost{background:transparent;color:#f87171;border:1px solid rgba(248,113,113,.35);border-radius:10px;padding:9px 14px;cursor:pointer;font-weight:600;margin-left:8px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(185px,1fr));gap:10px;margin-top:12px}
    .tile{background:#0f172a;border:1px solid #26304a;border-radius:12px;padding:12px}
    .tile b{display:block;font-size:15.5px;margin-top:4px}
    .steps{margin:10px 0 0;padding-left:18px;color:#cbd5e1;font-size:13.5px;line-height:1.55}
    .preview{margin-top:14px;border-radius:12px;border:1px solid #334155;max-width:100%;display:block}
    .hidden{display:none!important}
    #msg,#screen-msg{margin-top:12px;font-size:14px;color:#38bdf8}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <span class="badge">PELOTON CHILD BRIDGE · ENTERTAINMENT + LIVE SCREEN · 127.0.0.1 ONLY</span>
      <h1>Peloton Smart Bike → Apple Home</h1>
      <p style="margin:0;opacity:.92;font-size:14.5px">Exposes 1-tap <b>Netflix</b>, <b>Disney+</b>, <b>YouTube</b> &amp; <b>Peloton Home</b> command tiles, an iPhone Control Center Remote, a <b>Live Peloton Screen</b> camera feed, and automatic Dyson fan ride detection in Apple Home.</p>
    </div>

    <div class="card">
      <h2>Peloton Touchscreen — Netflix, Disney+, YouTube &amp; Live Screen (Wireless ADB)</h2>
      <ol class="steps">
        <li>On your Peloton screen, tap <b>⋯ (bottom-right) → Device Settings → About Tablet</b> and tap <b>Build Number 7 times</b> until <i>Developer Mode</i> is enabled.</li>
        <li>Go back to <b>Device Settings → System / Developer Options</b> and turn on <b>USB Debugging</b> (and <b>Wireless Debugging</b> if shown; on older Peloton tablets without a Wireless toggle, plug a USB-C cable into the back of the screen once and click <b>Enable Wi-Fi Port 5555 via USB</b> below).</li>
        <li>Find your Peloton's IP in <b>Device Settings → Wi-Fi → your network → IP address</b>, paste it below, click <b>Connect Peloton Screen</b>, and tap <b>"Always allow from this computer" → Allow</b> on the Peloton screen.</li>
      </ol>

      <div class="grid" id="screen-grid"></div>

      <div class="row" style="margin-top:10px">
        <div>
          <label>Peloton Tablet Wi-Fi IP Address</label>
          <input id="inp-ip" type="text" placeholder="192.168.10.55"/>
        </div>
        <div>
          <label>Wireless ADB Port</label>
          <input id="inp-port" type="number" value="5555" min="1" max="65535"/>
        </div>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px">
        <button class="primary" id="btn-save-ip" style="margin-top:0">Connect Peloton Screen</button>
        <button class="secondary" id="btn-usb-tcp">Enable Wi-Fi Port 5555 via USB</button>
        <button class="secondary" id="btn-preview">Preview Live Screen</button>
      </div>

      <label style="margin-top:16px">Test App Command Tiles &amp; Screen Power</label>
      <div class="grid" style="margin-top:6px">
        <button class="appbtn" data-app="netflix">Launch Netflix</button>
        <button class="appbtn" data-app="disney">Launch Disney+</button>
        <button class="appbtn" data-app="youtube">Launch YouTube</button>
        <button class="appbtn" data-app="peloton">Peloton Home</button>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="secondary" data-key="WAKE">Wake Screen</button>
        <button class="secondary" data-key="SLEEP">Sleep Screen</button>
        <button class="secondary" data-key="HOME">Android Home</button>
        <button class="secondary" data-key="BACK">Back</button>
        <button class="secondary" data-key="PLAY_PAUSE">Play / Pause</button>
        <button class="secondary" data-key="VOLUME_DOWN">Vol −</button>
        <button class="secondary" data-key="VOLUME_UP">Vol +</button>
      </div>

      <div id="screen-msg"></div>
      <img id="screen-img" class="preview hidden" alt="Peloton Live Screen Snapshot"/>
    </div>

    <div class="card hidden" id="live-card">
      <h2 id="rider-title">Connected</h2>
      <div class="grid" id="live-grid"></div>
      <div style="margin-top:14px">
        <button class="primary" id="btn-refresh" style="margin-top:0">Refresh Live Status</button>
        <button class="ghost" id="btn-unpair">Unpair Cloud Account</button>
      </div>
    </div>

    <div class="card" id="pair-card">
      <h2>Peloton Cloud Account — Active Ride Occupancy &amp; Dyson Cooldown</h2>
      <div class="tabs">
        <button class="tab active" id="tab-pw">Peloton Email &amp; Password</button>
        <button class="tab" id="tab-tok">Bearer / Refresh Token (SSO / MFA)</button>
      </div>
      <div id="box-pw">
        <label>Peloton Email or Username</label>
        <input id="inp-user" type="text" autocomplete="username" placeholder="you@example.com"/>
        <label>Peloton Password</label>
        <input id="inp-pass" type="password" autocomplete="current-password" placeholder="••••••••••••"/>
        <button class="primary" id="btn-login">Pair Peloton Account</button>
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
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const msg = $('msg');
    const smsg = $('screen-msg');
    $('tab-pw').onclick = () => { $('tab-pw').classList.add('active'); $('tab-tok').classList.remove('active'); $('box-pw').classList.remove('hidden'); $('box-tok').classList.add('hidden'); };
    $('tab-tok').onclick = () => { $('tab-tok').classList.add('active'); $('tab-pw').classList.remove('active'); $('box-tok').classList.remove('hidden'); $('box-pw').classList.add('hidden'); };

    function render(j) {
      const sc = j.screen || {};
      if (sc.host && !$('inp-ip').value) $('inp-ip').value = sc.host;
      if (sc.port) $('inp-port').value = sc.port;
      const connLabel = !sc.configured
        ? 'Not Configured Yet'
        : (sc.online ? (sc.authorized ? (sc.screenAwake ? 'Connected (Awake)' : 'Connected (Asleep)') : 'Tap Allow on Peloton') : 'Offline / Sleeping');
      $('screen-grid').innerHTML = [
        ['Screen Connection', connLabel],
        ['Tablet Endpoint', sc.configured ? (sc.host + ':' + sc.port) : 'Set IP below'],
        ['Active App', (sc.activeAppId || 'peloton').toUpperCase()],
        ['Apple Home Tiles', 'Netflix · Disney+ · YouTube · Live Screen']
      ].map(([k, v]) => '<div class="tile"><small style="color:#94a3b8">' + esc(k) + '</small><b>' + esc(v) + '</b></div>').join('');

      document.querySelectorAll('[data-app]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.app === sc.activeAppId);
      });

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
        ].map(([k, v]) => '<div class="tile"><small style="color:#94a3b8">' + esc(k) + '</small><b>' + esc(v) + '</b></div>').join('');
      } else {
        $('live-card').classList.add('hidden');
      }
    }

    async function load() {
      const r = await fetch('/api/status');
      render(await r.json());
    }

    $('btn-save-ip').onclick = async () => {
      smsg.textContent = 'Connecting to Peloton touchscreen over Wireless ADB (check Peloton screen for Allow prompt)...';
      const r = await fetch('/api/screen/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: $('inp-ip').value.trim(), port: Number($('inp-port').value) || 5555 })
      });
      const j = await r.json();
      if (!j.ok) { smsg.textContent = 'Error: ' + j.error; return; }
      smsg.textContent = j.screen.online
        ? 'Connected to Peloton touchscreen!'
        : (j.screen.lastError || 'Saved IP — wake Peloton screen and tap Allow if prompted.');
      await load();
    };

    $('btn-usb-tcp').onclick = async () => {
      smsg.textContent = 'Enabling Wireless ADB port 5555 over USB...';
      const r = await fetch('/api/screen/usb-tcpip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: Number($('inp-port').value) || 5555 })
      });
      const j = await r.json();
      smsg.textContent = j.ok ? j.message + ' You can unplug USB now!' : ('Note: ' + j.error);
    };

    $('btn-preview').onclick = async () => {
      smsg.textContent = 'Capturing live Peloton screen...';
      const r = await fetch('/api/screen/snapshot?t=' + Date.now());
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        smsg.textContent = 'Snapshot error: ' + (j.error || r.statusText);
        return;
      }
      const blob = await r.blob();
      const img = $('screen-img');
      img.src = URL.createObjectURL(blob);
      img.classList.remove('hidden');
      smsg.textContent = 'Live screen snapshot captured!';
    };

    document.querySelectorAll('[data-app]').forEach(btn => {
      btn.onclick = async () => {
        smsg.textContent = 'Launching ' + btn.textContent + ' on Peloton...';
        const r = await fetch('/api/screen/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ appId: btn.dataset.app })
        });
        const j = await r.json();
        smsg.textContent = j.ok ? ('Launched ' + j.launched + '!') : ('Error: ' + j.error);
        await load();
      };
    });

    document.querySelectorAll('[data-key]').forEach(btn => {
      btn.onclick = async () => {
        const r = await fetch('/api/screen/key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: btn.dataset.key })
        });
        const j = await r.json();
        smsg.textContent = j.ok ? ('Sent ' + btn.dataset.key + ' to Peloton.') : ('Error: ' + j.error);
        await load();
      };
    });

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
      msg.textContent = 'Peloton cloud credentials cleared.';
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
