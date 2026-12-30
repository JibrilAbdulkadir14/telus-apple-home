import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ALLOW_SCRIPTS_ARG =
  '--allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor,ffmpeg-for-homebridge';
export const ALARMDOTCOM_PLUGIN = 'homebridge-node-alarm-dot-com';
export const QOLSYS_PLUGIN = 'homebridge-qolsys';
export const SONY_BRAVIA_PLUGIN = 'homebridge-bravia-enhanced';
export const DYSON_PLUGIN = 'homebridge-dyson-pure-cool';
export const WHIRLPOOL_PLUGIN = 'homebridge-whirlpool-laundry';
export const PELOTON_PLUGIN = 'homebridge-peloton-bike';
export const COMPUTER_PLUGIN = 'homebridge-computer-control';
export const FIREWALL_RULE_NAME = 'Homebridge (Node.js)';

const VIRTUAL_NAME_PREFIX =
  /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const VIRTUAL_NAME_SUBSTRING =
  /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;

export function validateNodeVersion(versionString) {
  const major = Number(String(versionString ?? '').split('.')[0]);
  if (!Number.isSafeInteger(major) || major < 20) {
    throw new Error('Node.js 20 or newer is required (Node.js 22 LTS or 24 LTS recommended).');
  }
  return { major, isLts: major === 20 || major === 22 || major === 24 };
}

export function listAdapters(networkInterfaces) {
  const results = [];
  for (const [rawName, entries] of Object.entries(networkInterfaces ?? {})) {
    const name = rawName.trim();
    if (!name || VIRTUAL_NAME_PREFIX.test(name) || VIRTUAL_NAME_SUBSTRING.test(name)) continue;
    const ipv4 = (entries ?? []).find(entry =>
      (entry?.family === 'IPv4' || entry?.family === 4) &&
      !entry.internal &&
      typeof entry.address === 'string' &&
      !entry.address.startsWith('169.254.')
    );
    if (!ipv4) continue;
    // 192.168.56.1 is VirtualBox's default Host-Only adapter IP on Windows ("Ethernet N").
    const likelyVirtual = ipv4.address === '192.168.56.1';
    results.push({ name, address: ipv4.address, likelyVirtual });
  }
  return results.sort((a, b) => Number(a.likelyVirtual) - Number(b.likelyVirtual));
}

export function selectAdapter(adapters, answer) {
  const trimmed = String(answer ?? '').trim();
  if (!trimmed) throw new Error('Enter the number of your home network adapter.');
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (!Number.isSafeInteger(index) || !adapters[index]) {
      throw new Error('That adapter number is not in the list.');
    }
    return adapters[index].name;
  }
  const byName = adapters.find(adapter => adapter.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) return byName.name;
  throw new Error('Enter the number or exact name of an active home network adapter.');
}

export function parseCliArgs(argv) {
  let adapter = null;
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--adapter') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Pass an adapter number or name after --adapter.');
      adapter = value;
    } else if (arg.startsWith('--adapter=')) {
      const value = arg.slice('--adapter='.length);
      if (!value) throw new Error('Pass an adapter number or name after --adapter=.');
      adapter = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { adapter, checkOnly };
}

export function resolveHomeDir(platform, homedir, env = {}) {
  if (platform === 'darwin' && homedir === '/var/root' && /^[a-zA-Z0-9._-]+$/.test(env.SUDO_USER ?? '') && env.SUDO_USER !== 'root') {
    return path.posix.join('/Users', env.SUDO_USER);
  }
  return homedir;
}

export function updateBridgeConfig(rawJson, adapterName) {
  if (!adapterName || typeof adapterName !== 'string') {
    throw new Error('A valid network adapter name is required.');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Existing Homebridge config.json is not valid JSON; refusing to modify it.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Existing Homebridge config.json must contain a JSON object.');
  }
  const bridge = parsed.bridge && typeof parsed.bridge === 'object' && !Array.isArray(parsed.bridge)
    ? parsed.bridge
    : {};
  const platforms = Array.isArray(parsed.platforms)
    ? parsed.platforms.map(p => {
        if (p && typeof p === 'object' && p.platform === 'config') {
          return { ...p, host: '127.0.0.1', auth: 'form' };
        }
        return p;
      })
    : undefined;
  const updated = {
    ...parsed,
    ...(platforms !== undefined ? { platforms } : {}),
    bridge: {
      ...bridge,
      advertiser: 'ciao',
      bind: [adapterName]
    }
  };
  return `${JSON.stringify(updated, null, 4)}\n`;
}

export async function writeUpdatedBridgeConfig(configPath, adapterName) {
  const current = await readFile(configPath, 'utf8');
  const next = updateBridgeConfig(current, adapterName);
  const partial = `${configPath}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, next, { encoding: 'utf8', flag: 'wx' });
    await rename(partial, configPath);
  } finally {
    await rm(partial, { force: true });
  }
}

export function mergeStartupOptions(existing, { globalModules, useSystemCa = false }) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : {};
  const env = base.env && typeof base.env === 'object' && !Array.isArray(base.env)
    ? { ...base.env }
    : {};
  if (globalModules) {
    env.UIX_CUSTOM_PLUGIN_PATH = globalModules;
    env.NODE_PATH = globalModules;
  }
  if (useSystemCa) {
    env.NODE_USE_SYSTEM_CA = '1';
    env.NODE_OPTIONS = '--use-system-ca';
  }
  return {
    debugMode: Boolean(base.debugMode),
    keepOrphans: Boolean(base.keepOrphans),
    insecureMode: base.insecureMode !== false,
    ...base,
    env
  };
}

export const TELUS_PATCH_MARKER = '// TELUS-APPLE-HOME-PATCH-V1';

export const PATCHED_CAMERA_HANDLER_JS = `${TELUS_PATCH_MARKER}
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CameraHandler = void 0;
const node_alarm_dot_com_1 = require("node-alarm-dot-com");
const BaseHandler_1 = require("./BaseHandler");
let AdcCameraStreamingDelegate = null;
try {
    ({ AdcCameraStreamingDelegate } = require("./adc-camera-streamer.cjs"));
}
catch { }
const MOTION_HOLD_MS = 15000;
class CameraHandler extends BaseHandler_1.BaseHandler {
    motionTimers = new Map();
    streamDelegates = new Map();
    constructor(ctx) {
        super(ctx);
    }
    _attachCameraStreamController(accessory) {
        if (!AdcCameraStreamingDelegate || this.streamDelegates.has(accessory.UUID)) {
            return;
        }
        const hap = this.ctx.api?.hap;
        if (!hap?.CameraController || typeof accessory.configureController !== 'function') {
            return;
        }
        try {
            const delegate = new AdcCameraStreamingDelegate({
                accessory,
                ctx: this.ctx,
                adcApi: node_alarm_dot_com_1
            });
            accessory.configureController(delegate.createController());
            this.streamDelegates.set(accessory.UUID, delegate);
            this.ctx.api?.updatePlatformAccessories?.([accessory]);
        }
        catch (err) {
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
        accessory.context = {
            accID: id,
            name: name,
            model: model,
            motionDetected: false,
            motionActiveUntil: 0,
            isDoorbell: isDoorbell,
            isNotCommunicating: Boolean(camera.attributes.isNotCommunicating),
            cameraType: 'default'
        };
        if (!ignoredDevices.includes(id)) {
            log.info(\`Adding \${model} "\${name}" (id=\${id}, uuid=\${accessory.UUID})\`);
            if (isDoorbell) {
                this.ctx.addAccessory(accessory, hap.Service.Doorbell, model);
                if (!accessory.getService(hap.Service.MotionSensor)) {
                    accessory.addService(hap.Service.MotionSensor);
                }
            }
            else {
                this.ctx.addAccessory(accessory, hap.Service.MotionSensor, model);
            }
            this.setup(accessory);
            this.stat(accessory, camera);
        }
    }
    setup(accessory) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const model = accessory.context.model;
        accessory.context.motionDetected = Boolean(accessory.context.motionDetected);
        accessory.context.motionActiveUntil = Number(accessory.context.motionActiveUntil) || 0;
        this.setAccessoryInfo(accessory, model);
        this.registerIdentify(accessory);
        if (accessory.context.isDoorbell) {
            const doorbellService = accessory.getService(hap.Service.Doorbell);
            if (doorbellService !== undefined) {
                doorbellService.setPrimaryService(true);
                doorbellService
                    .getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent)
                    .removeAllListeners('get')
                    .on('get', (callback) => callback(null, null));
            }
        }
        let motionService = accessory.getService(hap.Service.MotionSensor);
        if (motionService === undefined) {
            motionService = accessory.addService(hap.Service.MotionSensor);
        }
        motionService
            .getCharacteristic(hap.Characteristic.MotionDetected)
            .removeAllListeners('get')
            .on('get', (callback) => callback(null, Boolean(accessory.context.motionDetected)));
        this._attachCameraStreamController(accessory);
    }
    reconcileDoorbell(accessory, camera) {
        const { api } = this.ctx;
        const hap = api.hap;
        const isDoorbell = Boolean(camera.attributes.isDoorbellCamera);
        if (accessory.context.isDoorbell === isDoorbell) {
            return;
        }
        accessory.context.isDoorbell = isDoorbell;
        if (isDoorbell) {
            if (accessory.getService(hap.Service.Doorbell) === undefined) {
                accessory.addService(hap.Service.Doorbell);
            }
        }
        else {
            const doorbellService = accessory.getService(hap.Service.Doorbell);
            if (doorbellService !== undefined) {
                accessory.removeService(doorbellService);
            }
        }
        this.setup(accessory);
    }
    stat(accessory, camera) {
        const wasOffline = Boolean(accessory.context.isNotCommunicating);
        const nowOffline = Boolean(camera?.attributes?.isNotCommunicating);
        accessory.context.isNotCommunicating = nowOffline;
        if (nowOffline && !wasOffline) {
            this.ctx.log?.warn?.(\`[TELUS Camera] "\${accessory.context.name}" (\${accessory.context.model}) is currently offline / not communicating with TELUS.\`);
        }
        this.reconcileDoorbell(accessory, camera);
        this._attachCameraStreamController(accessory);
        const { api, log } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        const name = accessory.context.name;
        log.debug(\`Polling camera \${name} (\${id})\`);
        if (accessory.context.motionDetected && Date.now() >= (accessory.context.motionActiveUntil || 0)) {
            accessory.context.motionDetected = false;
            const motionService = accessory.getService(hap.Service.MotionSensor);
            motionService?.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(false);
        }
    }
    triggerMotionPulse(accessory, eventType) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        const name = accessory.context.name;
        const notify = log.logger ? log.logger.info.bind(log.logger) : log.warn.bind(log);
        notify(\`Camera motion/activity detected for "\${name}" (\${id}, eventType=\${eventType})\`);
        accessory.context.motionDetected = true;
        accessory.context.motionActiveUntil = Date.now() + MOTION_HOLD_MS;
        const motionService = accessory.getService(hap.Service.MotionSensor);
        motionService?.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(true);
        const prev = this.motionTimers.get(accessory.UUID);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
            this.motionTimers.delete(accessory.UUID);
            accessory.context.motionDetected = false;
            accessory.context.motionActiveUntil = 0;
            motionService?.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(false);
        }, MOTION_HOLD_MS);
        if (typeof timer.unref === 'function') timer.unref();
        this.motionTimers.set(accessory.UUID, timer);
    }
    statFromWebSocket(accessory, eventType) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        const name = accessory.context.name;
        if (eventType === node_alarm_dot_com_1.WebSocketEventTypes.VideoCameraTriggered && accessory.context.isDoorbell) {
            const notify = log.logger ? log.logger.info.bind(log.logger) : log.warn.bind(log);
            notify(\`Doorbell ring detected for "\${name}" (\${id})\`);
            const doorbellService = accessory.getService(hap.Service.Doorbell);
            doorbellService
                ?.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent)
                .updateValue(hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
            this.triggerMotionPulse(accessory, eventType);
            return true;
        }
        this.triggerMotionPulse(accessory, eventType);
        return true;
    }
}
exports.CameraHandler = CameraHandler;
`;

export const PATCHED_THERMOSTAT_HANDLER_JS = `${TELUS_PATCH_MARKER}
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ThermostatHandler = void 0;
const node_alarm_dot_com_1 = require("node-alarm-dot-com");
const States_1 = require("node-alarm-dot-com/dist/_models/States");
const BaseHandler_1 = require("./BaseHandler");
class ThermostatHandler extends BaseHandler_1.BaseHandler {
    constructor(ctx) {
        super(ctx);
    }
    add(thermostat) {
        const { api, log, ignoredDevices, tempDisplayUnitSetting } = this.ctx;
        const hap = api.hap;
        const id = thermostat.id;
        const model = 'Thermostat';
        const name = thermostat.attributes.description;
        const accessory = this.createAccessory(id, name);
        const shouldConvertToC = tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
        const currentTemperature = clampCurrentTempC(toValidCelsius(thermostat.attributes.ambientTemp, shouldConvertToC, 21));
        const rawSetpointInF = Number(thermostat.attributes.desiredHeatSetpoint) > 45 || Number(thermostat.attributes.desiredCoolSetpoint) > 45;
        accessory.context = {
            accID: id,
            name: name,
            thermostatType: model,
            state: getThermostatCurrentState(thermostat.attributes.state, hap, thermostat.attributes.inferredState),
            desiredState: getThermostatTargetState(thermostat.attributes.desiredState, hap),
            currentTemperature: currentTemperature,
            targetTemperature: getThermostatTargetTemperature(thermostat, shouldConvertToC),
            rawSetpointInF: rawSetpointInF,
            supportsHumidity: thermostat.attributes.supportsHumidity,
            humidityLevel: thermostat.attributes.humidityLevel ?? 0
        };
        if (!ignoredDevices.includes(id)) {
            log.info(\`Adding \${model} "\${name}" (id=\${id}, uuid=\${accessory.UUID}) (current temp: \${currentTemperature})\`);
            this.ctx.addAccessory(accessory, hap.Service.Thermostat, model);
            this.setup(accessory);
            this.stat(accessory, thermostat);
        }
    }
    setup(accessory) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        const model = accessory.context.thermostatType;
        if (!hap.Characteristic.TargetTemperature && log.logLevel > 1) {
            log.error(\`Unrecognized thermostat \${id}\`);
            return;
        }
        if (Number(accessory.context.targetTemperature) > 45) {
            accessory.context.rawSetpointInF = true;
        }
        accessory.context.currentTemperature = clampCurrentTempC(toValidCelsius(accessory.context.currentTemperature, false, 21));
        accessory.context.targetTemperature = clampTargetTempC(toValidCelsius(accessory.context.targetTemperature, false, 21));
        this.setAccessoryInfo(accessory, model);
        this.registerIdentify(accessory);
        const service = accessory.getService(hap.Service.Thermostat);
        if (service === undefined) {
            log.error(\`Trouble getting HomeKit accessory information for \${id}\`);
            return;
        }
        service.getCharacteristic(hap.Characteristic.CurrentTemperature).updateValue(accessory.context.currentTemperature);
        service.getCharacteristic(hap.Characteristic.TargetTemperature).updateValue(accessory.context.targetTemperature);
        service
            .getCharacteristic(hap.Characteristic.CurrentHeatingCoolingState)
            .removeAllListeners('get')
            .on('get', (callback) => callback(null, accessory.context.state));
        service
            .getCharacteristic(hap.Characteristic.TargetHeatingCoolingState)
            .removeAllListeners('get')
            .removeAllListeners('set')
            .on('get', (callback) => callback(null, accessory.context.desiredState))
            .on('set', (value, callback) => this.changeThermostatState(accessory, value, callback));
        service
            .getCharacteristic(hap.Characteristic.CurrentTemperature)
            .removeAllListeners('get')
            .on('get', (callback) => callback(null, accessory.context.currentTemperature));
        service
            .getCharacteristic(hap.Characteristic.TargetTemperature)
            .removeAllListeners('get')
            .removeAllListeners('set')
            .on('get', (callback) => callback(null, accessory.context.targetTemperature))
            .on('set', (value, callback) => this.changeThermostatTargetTemperature(accessory, value, callback));
        if (accessory.context.supportsHumidity) {
            service
                .getCharacteristic(hap.Characteristic.CurrentRelativeHumidity)
                .removeAllListeners('get')
                .on('get', (callback) => callback(null, accessory.context.humidityLevel));
        }
    }
    stat(accessory, thermostat) {
        const { api, log, tempDisplayUnitSetting } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        const name = accessory.context.name;
        const shouldConvertToC = tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
        if (Number(thermostat.attributes.desiredHeatSetpoint) > 45 || Number(thermostat.attributes.desiredCoolSetpoint) > 45) {
            accessory.context.rawSetpointInF = true;
        }
        const currentTemperature = clampCurrentTempC(toValidCelsius(thermostat.attributes.ambientTemp, shouldConvertToC, accessory.context.currentTemperature ?? 21));
        const targetTemperature = getThermostatTargetTemperature(thermostat, shouldConvertToC);
        const currentState = getThermostatCurrentState(thermostat.attributes.state, hap, thermostat.attributes.inferredState);
        const targetState = getThermostatTargetState(thermostat.attributes.desiredState, hap);
        const humidityLevel = thermostat.attributes.humidityLevel;
        const thermostatService = accessory.getService(hap.Service.Thermostat);
        if (thermostatService === undefined) {
            log.error(\`Thermostat service was undefined when attempting to stat thermostat state for device id \${id}\`);
            return;
        }
        if (currentTemperature !== accessory.context.currentTemperature) {
            accessory.context.currentTemperature = currentTemperature;
            thermostatService.getCharacteristic(hap.Characteristic.CurrentTemperature).updateValue(currentTemperature);
        }
        if (targetTemperature && targetTemperature !== accessory.context.targetTemperature) {
            accessory.context.targetTemperature = targetTemperature;
            thermostatService.getCharacteristic(hap.Characteristic.TargetTemperature).updateValue(targetTemperature);
        }
        if (currentState !== accessory.context.state) {
            accessory.context.state = currentState;
            thermostatService.getCharacteristic(hap.Characteristic.CurrentHeatingCoolingState).updateValue(currentState);
        }
        if (targetState !== accessory.context.desiredState) {
            accessory.context.desiredState = targetState;
            thermostatService.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState).updateValue(targetState);
        }
        if (accessory.context.supportsHumidity && humidityLevel !== undefined && humidityLevel !== accessory.context.humidityLevel) {
            accessory.context.humidityLevel = humidityLevel;
            thermostatService.getCharacteristic(hap.Characteristic.CurrentRelativeHumidity).updateValue(humidityLevel);
        }
    }
    async changeThermostatState(accessory, value, callback) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        let newState;
        switch (value) {
            case hap.Characteristic.TargetHeatingCoolingState.HEAT:
                newState = States_1.THERMOSTAT_STATES.HEATING;
                break;
            case hap.Characteristic.TargetHeatingCoolingState.COOL:
                newState = States_1.THERMOSTAT_STATES.COOLING;
                break;
            case hap.Characteristic.TargetHeatingCoolingState.AUTO:
                newState = States_1.THERMOSTAT_STATES.AUTO;
                break;
            case hap.Characteristic.TargetHeatingCoolingState.OFF:
                newState = States_1.THERMOSTAT_STATES.OFF;
                break;
            default:
                return callback(new Error(\`Unsupported thermostat target state \${value}\`));
        }
        accessory.context.desiredState = value;
        await this.ctx
            .loginSession()
            .then((res) => (0, node_alarm_dot_com_1.setThermostatState)(id, newState, res))
            .then((res) => res.data)
            .then((thermostat) => this.stat(accessory, thermostat))
            .then(() => callback())
            .catch((err) => {
            log.error(\`Error: Failed to change thermostat state: \${err.stack}\`);
            this.ctx.refreshDevices();
            callback(err);
        });
    }
    async changeThermostatTargetTemperature(accessory, value, callback) {
        const { api, log, tempDisplayUnitSetting } = this.ctx;
        const hap = api.hap;
        const id = accessory.context.accID;
        const clampedC = clampTargetTempC(value);
        let method;
        switch (accessory.context.desiredState) {
            case hap.Characteristic.TargetHeatingCoolingState.HEAT:
                method = node_alarm_dot_com_1.setThermostatTargetHeatTemperature;
                break;
            case hap.Characteristic.TargetHeatingCoolingState.COOL:
                method = node_alarm_dot_com_1.setThermostatTargetCoolTemperature;
                break;
            case hap.Characteristic.TargetHeatingCoolingState.AUTO:
                if (accessory.context.state === hap.Characteristic.CurrentHeatingCoolingState.COOL) {
                    method = node_alarm_dot_com_1.setThermostatTargetCoolTemperature;
                }
                else if (accessory.context.state === hap.Characteristic.CurrentHeatingCoolingState.HEAT) {
                    method = node_alarm_dot_com_1.setThermostatTargetHeatTemperature;
                }
                else {
                    method = (accessory.context.currentTemperature ?? 21) <= clampedC
                        ? node_alarm_dot_com_1.setThermostatTargetHeatTemperature
                        : node_alarm_dot_com_1.setThermostatTargetCoolTemperature;
                }
                break;
            default:
                accessory.context.targetTemperature = clampedC;
                return callback();
        }
        accessory.context.targetTemperature = clampedC;
        const sendInF = tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT || accessory.context.rawSetpointInF !== false;
        const apiTemp = sendInF ? convertCtoF(clampedC) : clampedC;
        await this.ctx
            .loginSession()
            .then((res) => method(id, apiTemp, res))
            .then((res) => res.data)
            .then((thermostat) => this.stat(accessory, thermostat))
            .then(() => callback())
            .catch((err) => {
            log.error(\`Error: Failed to change thermostat temp: \${err.stack}\`);
            this.ctx.refreshDevices();
            callback(err);
        });
    }
    statFromWebSocket(accessory, event) {
        const { api } = this.ctx;
        const hap = api.hap;
        const shouldConvertToC = this.ctx.tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
        const service = accessory.getService(hap.Service.Thermostat);
        if (!service) return false;
        switch (event.EventType) {
            case node_alarm_dot_com_1.WebSocketEventTypes.ThermostatModeChanged: {
                const targetState = event.EventValue;
                if (targetState !== accessory.context.desiredState) {
                    accessory.context.desiredState = targetState;
                    service.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState).updateValue(targetState);
                }
                if (targetState !== hap.Characteristic.TargetHeatingCoolingState.AUTO && targetState !== accessory.context.state) {
                    accessory.context.state = targetState;
                    service.getCharacteristic(hap.Characteristic.CurrentHeatingCoolingState).updateValue(targetState);
                }
                return true;
            }
            case node_alarm_dot_com_1.WebSocketEventTypes.ThermostatSetPointChanged: {
                if (Number(event.EventValue) > 45) accessory.context.rawSetpointInF = true;
                const temp = clampTargetTempC(toValidCelsius(event.EventValue, shouldConvertToC, accessory.context.targetTemperature ?? 21));
                if (temp !== accessory.context.targetTemperature) {
                    accessory.context.targetTemperature = temp;
                    service.getCharacteristic(hap.Characteristic.TargetTemperature).updateValue(temp);
                }
                return true;
            }
            default:
                return false;
        }
    }
}
exports.ThermostatHandler = ThermostatHandler;
function getThermostatCurrentState(state, hap, inferredState) {
    const effective = state === States_1.THERMOSTAT_STATES.AUTO && inferredState !== undefined && inferredState !== States_1.THERMOSTAT_STATES.AUTO
        ? inferredState
        : state;
    switch (effective) {
        case States_1.THERMOSTAT_STATES.HEATING:
            return hap.Characteristic.CurrentHeatingCoolingState.HEAT;
        case States_1.THERMOSTAT_STATES.COOLING:
            return hap.Characteristic.CurrentHeatingCoolingState.COOL;
        default:
            return hap.Characteristic.CurrentHeatingCoolingState.OFF;
    }
}
function getThermostatTargetState(state, hap) {
    switch (state) {
        case States_1.THERMOSTAT_STATES.HEATING:
            return hap.Characteristic.TargetHeatingCoolingState.HEAT;
        case States_1.THERMOSTAT_STATES.COOLING:
            return hap.Characteristic.TargetHeatingCoolingState.COOL;
        case States_1.THERMOSTAT_STATES.AUTO:
            return hap.Characteristic.TargetHeatingCoolingState.AUTO;
        default:
            return hap.Characteristic.TargetHeatingCoolingState.OFF;
    }
}
function getThermostatTargetTemperature(thermostat, convertToC) {
    let value;
    switch (thermostat.attributes.desiredState) {
        case States_1.THERMOSTAT_STATES.HEATING:
            value = thermostat.attributes.desiredHeatSetpoint;
            break;
        case States_1.THERMOSTAT_STATES.COOLING:
            value = thermostat.attributes.desiredCoolSetpoint;
            break;
        default:
            value = thermostat.attributes.inferredState === States_1.THERMOSTAT_STATES.HEATING
                ? thermostat.attributes.desiredHeatSetpoint
                : (thermostat.attributes.desiredCoolSetpoint ?? thermostat.attributes.desiredHeatSetpoint);
            break;
    }
    return clampTargetTempC(toValidCelsius(value, convertToC, 21));
}
function convertFtoC(f) {
    return Math.round((((f - 32) * 5) / 9) * 2) / 2;
}
function convertCtoF(c) {
    return Math.round((c * 9) / 5 + 32);
}
function toValidCelsius(raw, forceConvert, fallback = 21) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    const c = (forceConvert || n > 45) ? convertFtoC(n) : n;
    return Math.round(c * 2) / 2;
}
function clampTargetTempC(c) {
    const n = Number(c);
    if (!Number.isFinite(n)) return 21;
    return Math.min(38, Math.max(10, Math.round(n * 2) / 2));
}
function clampCurrentTempC(c) {
    const n = Number(c);
    if (!Number.isFinite(n)) return 21;
    return Math.min(100, Math.max(-40, Math.round(n * 2) / 2));
}
`;

export function transformAdcIndexJs(source) {
  if (source.startsWith(TELUS_PATCH_MARKER)) return source;
  let next = source;
  next = next.replace(
    'const client = new WebSocket(wsUrl);',
    `let WsImpl = globalThis.WebSocket;
            for (const cand of [
                path_1.default.resolve(__dirname, '../../homebridge-config-ui-x/node_modules/ws'),
                path_1.default.resolve(__dirname, '../../homebridge-qolsys/node_modules/ws'),
                'ws'
            ]) {
                try {
                    const mod = require(cand);
                    WsImpl = mod.WebSocket || mod.default || mod;
                    break;
                } catch {}
            }
            const client = WsImpl !== globalThis.WebSocket
                ? new WsImpl(wsUrl, { headers: { Origin: 'https://www.alarm.com', 'User-Agent': 'Mozilla/5.0' } })
                : new WsImpl(wsUrl);`
  );
  next = next.replace(
    'const wsEvent = JSON.parse(event.data);',
    'const wsEvent = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));'
  );
  next = next.replace(
    `const deviceId = String(\`\${event.UnitId}-\${event.DeviceId}\`);
            const matchesId = (id) => id === deviceId || id.endsWith('/' + deviceId);
            const accessory = this.accessories.find((a) => matchesId(a.context.accID));`,
    `const deviceId = String(\`\${event.UnitId}-\${event.DeviceId}\`);
            const rawDevSuffix = event.DeviceId !== undefined && event.DeviceId !== null ? \`-\${event.DeviceId}\` : '';
            const matchesId = (id) => id === deviceId || id.endsWith('/' + deviceId);
            const accessory = this.accessories.find((a) => matchesId(String(a.context.accID || '')))
                || (rawDevSuffix ? this.accessories.find((a) => String(a.context.accID || '').endsWith(rawDevSuffix)) : undefined);`
  );
  next = next.replace(
    `else if ((0, Contexts_1.isCamera)(accessory)) {
                if (node_alarm_dot_com_1.CAMERA_EVENT_TYPES.has(EventType)) {
                    this.cameraHandler.statFromWebSocket(accessory, EventType);
                }
                else {
                    this.log.debug(\`WebSocket: unknown camera event type \${EventType} for \${accessory.context.name}\`);
                }
            }`,
    `else if ((0, Contexts_1.isCamera)(accessory)) {
                this.cameraHandler.statFromWebSocket(accessory, EventType);
            }`
  );
  return `${TELUS_PATCH_MARKER}\n${next}`;
}

export function healCachedAccessoriesList(accessories) {
  if (!Array.isArray(accessories)) return { changed: false, accessories };
  let changed = false;
  const toC = val => Math.min(38, Math.max(10, Math.round((((Number(val) - 32) * 5) / 9) * 2) / 2));
  for (const acc of accessories) {
    if (acc?.context && Number(acc.context.targetTemperature) > 38) {
      acc.context.rawSetpointInF = true;
      acc.context.targetTemperature = toC(acc.context.targetTemperature);
      changed = true;
    }
    for (const svc of acc?.services || []) {
      for (const ch of svc?.characteristics || []) {
        if (ch?.displayName === 'Target Temperature' && Number(ch.value) > 38) {
          ch.value = toC(ch.value);
          changed = true;
        }
      }
    }
  }
  return { changed, accessories };
}

export const DEFAULT_BRAVIA_APPS = [
  { title: 'Netflix' },
  { title: 'YouTube' },
  { title: 'Prime Video' },
  { title: 'Disney' },
  { title: 'Apple TV' },
  { title: 'Spotify' }
];

export function mergeSmartHomePlatforms(configObj, { discoveredSonyTvs = [], makeMac, makePort }) {
  if (!configObj || typeof configObj !== 'object' || Array.isArray(configObj)) {
    throw new Error('Homebridge config must be a JSON object.');
  }
  const platforms = Array.isArray(configObj.platforms)
    ? configObj.platforms.map(p => (p && typeof p === 'object' && p.platform === 'config'
        ? { ...p, host: '127.0.0.1', auth: 'form' }
        : p))
    : [];

  // 1. Sony Bravia TVs (BraviaPlatform) — isolated in its own Child Bridge so Alarm.com is never affected.
  let braviaIdx = platforms.findIndex(p => p && p.platform === 'BraviaPlatform');
  const existingBravia = braviaIdx >= 0 ? platforms[braviaIdx] : null;
  const existingTvs = Array.isArray(existingBravia?.tvs) ? existingBravia.tvs.map(t => ({ ...t })) : [];

  const usedPorts = new Set(existingTvs.map(t => Number(t?.serverPort)).filter(n => Number.isInteger(n) && n > 0));
  const usedNames = new Set(existingTvs.map(t => String(t?.name || '').toLowerCase()).filter(Boolean));
  const nextServerPort = () => {
    let p = 8999;
    while (usedPorts.has(p)) p--;
    usedPorts.add(p);
    return p;
  };
  const normMac = m => {
    const h = String(m || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return h.length === 12 ? h.match(/.{2}/g).join(':') : '';
  };

  for (const d of discoveredSonyTvs) {
    if (!d || !d.ip) continue;
    const dMac = normMac(d.mac);
    const match = existingTvs.find(
      t => t.ip === d.ip || (dMac && normMac(t.mac) === dMac)
    );
    if (match) {
      match.ip = d.ip;
      if (dMac && !match.mac) match.mac = dMac;
      if (!match.serverPort) match.serverPort = nextServerPort();
      if (match.externalaccessory === undefined) match.externalaccessory = true;
    } else {
      let baseName = String(d.name || d.modelName || 'Sony Bravia TV').trim() || 'Sony Bravia TV';
      let finalName = baseName;
      let suffix = 2;
      while (usedNames.has(finalName.toLowerCase())) {
        finalName = `${baseName} ${suffix++}`;
      }
      usedNames.add(finalName.toLowerCase());
      const tvEntry = {
        name: finalName,
        ip: d.ip,
        serverPort: nextServerPort(),
        externalaccessory: true,
        soundoutput: 'speaker',
        sources: ['extInput:hdmi'],
        applications: DEFAULT_BRAVIA_APPS.map(a => ({ ...a })),
        maxInputSources: 40
      };
      if (dMac) tvEntry.mac = dMac;
      existingTvs.push(tvEntry);
    }
  }

  const braviaBlock = {
    name: existingBravia?.name || 'Sony Bravia TV',
    platform: 'BraviaPlatform',
    autoscan: existingBravia?.autoscan !== false,
    ...(existingBravia || {}),
    tvs: existingTvs,
    _bridge: existingBravia?._bridge || {
      username: makeMac(),
      port: makePort(),
      name: 'Sony Bravia TV Bridge'
    }
  };
  braviaBlock.autoscan = existingBravia?.autoscan !== false;
  if (braviaIdx >= 0) {
    platforms[braviaIdx] = braviaBlock;
  } else {
    platforms.push(braviaBlock);
  }

  // 2. Dyson Wi-Fi Purifiers / Fans / Heaters (DysonPureCoolPlatform) — isolated in its own Child Bridge.
  let dysonIdx = platforms.findIndex(p => p && p.platform === 'DysonPureCoolPlatform');
  const existingDyson = dysonIdx >= 0 ? platforms[dysonIdx] : null;
  const dysonBlock = {
    name: existingDyson?.name || 'Dyson',
    platform: 'DysonPureCoolPlatform',
    devices: Array.isArray(existingDyson?.devices) ? existingDyson.devices : [],
    updateInterval: existingDyson?.updateInterval || 60000,
    credentialsGeneratorPort: existingDyson?.credentialsGeneratorPort || 48000,
    ...(existingDyson || {}),
    _bridge: existingDyson?._bridge || {
      username: makeMac(),
      port: makePort(),
      name: 'Dyson Smart Home Bridge'
    }
  };
  if (!Array.isArray(dysonBlock.devices)) dysonBlock.devices = [];
  if (dysonIdx >= 0) {
    platforms[dysonIdx] = dysonBlock;
  } else {
    platforms.push(dysonBlock);
  }

  // 3. Whirlpool / Maytag Smart Washers & Dryers (WhirlpoolLaundryPlatform) — isolated in its own Child Bridge.
  let whirlpoolIdx = platforms.findIndex(p => p && p.platform === 'WhirlpoolLaundryPlatform');
  const existingWhirlpool = whirlpoolIdx >= 0 ? platforms[whirlpoolIdx] : null;
  const whirlpoolBlock = {
    name: existingWhirlpool?.name || 'Whirlpool Laundry',
    platform: 'WhirlpoolLaundryPlatform',
    brand: existingWhirlpool?.brand || 'whirlpool',
    region: existingWhirlpool?.region || 'US',
    pairingPort: existingWhirlpool?.pairingPort || 48001,
    pollInterval: existingWhirlpool?.pollInterval || 60000,
    enableDoorSensor: existingWhirlpool?.enableDoorSensor !== false,
    enableCycleCompleteAlert: existingWhirlpool?.enableCycleCompleteAlert !== false,
    enableDrumLight: existingWhirlpool?.enableDrumLight !== false,
    ...(existingWhirlpool || {}),
    _bridge: existingWhirlpool?._bridge || {
      username: makeMac(),
      port: makePort(),
      name: 'Whirlpool Laundry Bridge'
    }
  };
  if (whirlpoolIdx >= 0) {
    platforms[whirlpoolIdx] = whirlpoolBlock;
  } else {
    platforms.push(whirlpoolBlock);
  }

  // 4. Peloton Smart Bike (PelotonBikePlatform) — isolated in its own Child Bridge.
  let pelotonIdx = platforms.findIndex(p => p && p.platform === 'PelotonBikePlatform');
  const existingPeloton = pelotonIdx >= 0 ? platforms[pelotonIdx] : null;
  const pelotonBlock = {
    name: existingPeloton?.name || 'Peloton Bike',
    platform: 'PelotonBikePlatform',
    pairingPort: existingPeloton?.pairingPort || 48003,
    pollInterval: existingPeloton?.pollInterval || 45000,
    cooldownMinutes: existingPeloton?.cooldownMinutes ?? 2,
    cyclingOnly: Boolean(existingPeloton?.cyclingOnly),
    enableWorkoutCompleteAlert: existingPeloton?.enableWorkoutCompleteAlert !== false,
    ...(existingPeloton || {}),
    _bridge: existingPeloton?._bridge || {
      username: makeMac(),
      port: makePort(),
      name: 'Peloton Smart Bike Bridge'
    }
  };
  if (pelotonIdx >= 0) {
    platforms[pelotonIdx] = pelotonBlock;
  } else {
    platforms.push(pelotonBlock);
  }

  // 5. MacBook Pro & Windows PC (ComputerControlPlatform) — isolated in its own Child Bridge.
  let compIdx = platforms.findIndex(p => p && p.platform === 'ComputerControlPlatform');
  const existingComp = compIdx >= 0 ? platforms[compIdx] : null;
  const compBlock = {
    name: existingComp?.name || 'Computers',
    platform: 'ComputerControlPlatform',
    macbookName: existingComp?.macbookName || 'MacBook Pro',
    windowsName: existingComp?.windowsName || 'Windows PC',
    offAction: existingComp?.offAction || 'lock',
    enableOccupancySensor: existingComp?.enableOccupancySensor !== false,
    pollInterval: existingComp?.pollInterval || 15000,
    pairingPort: existingComp?.pairingPort || 48004,
    ...(existingComp || {}),
    _bridge: existingComp?._bridge || {
      username: makeMac(),
      port: makePort(),
      name: 'Computers Bridge'
    }
  };
  if (compIdx >= 0) {
    platforms[compIdx] = compBlock;
  } else {
    platforms.push(compBlock);
  }

  return {
    ...configObj,
    platforms
  };
}

export const SONY_BUTTONS_PATCH_MARKER = '// TELUS-SONY-BUTTONS-PATCH-V1';
export const BRAVIA_LOCALHOST_PATCH_MARKER = '// TELUS-BRAVIA-LOCALHOST-PATCH-V1';
export const HAP_LOCALHOST_INSECURE_MARKER = '// TELUS-HAP-LOCALHOST-INSECURE-V1';

export function transformHapServerLocalhostInsecureJs(source) {
  if (typeof source !== 'string' || !source.includes('handleAccessories(connection,')) {
    throw new Error('Unexpected HAPServer.js layout.');
  }
  if (source.includes(HAP_LOCALHOST_INSECURE_MARKER)) return source;

  let next = source.replace(/\r\n/g, '\n');
  if (!next.includes("from 'node:os'") && !next.includes('from "node:os"') && !next.includes('require("os")')) {
    if (next.includes("import { EventEmitter } from 'node:events';")) {
      next = next.replace(
        "import { EventEmitter } from 'node:events';",
        "import { EventEmitter } from 'node:events';\nimport os from 'node:os';"
      );
    } else if (next.includes('"use strict";')) {
      next = next.replace('"use strict";', '"use strict";\nconst os = require("os");');
    }
  }
  next = next.replace(
    '        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));\n    }',
    `        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));
    }
    _allowInsecureForConnection(connection) {
        if (!this.allowInsecureRequest) {
            return false;
        }
        const ra = String(connection?.remoteAddress || '').replace(/^::ffff:/, '');
        if (!ra) {
            return false;
        }
        if (ra === '127.0.0.1' || ra === '::1') {
            return true;
        }
        const la = String(connection?.localAddress || '').replace(/^::ffff:/, '');
        if (ra === la) {
            return true;
        }
        for (const list of Object.values((typeof os !== 'undefined' && os.networkInterfaces ? os.networkInterfaces() : null) || {})) {
            for (const iface of list || []) {
                if (iface && iface.address === ra) {
                    return true;
                }
            }
        }
        return false;
    }`
  );
  next = next.replace(
    'const maxBodySize = connection.isAuthenticated() || this.allowInsecureRequest',
    'const maxBodySize = connection.isAuthenticated() || this._allowInsecureForConnection(connection)'
  );
  next = next.replace(
    'handleIdentifyRequest(_connection, _url, _request, _data, response) {\n        // POST body is empty\n        if (this.accessoryInfo.paired() && !this.allowInsecureRequest) {',
    'handleIdentifyRequest(connection, _url, _request, _data, response) {\n        // POST body is empty\n        if (this.accessoryInfo.paired() && !this._allowInsecureForConnection(connection)) {'
  );
  next = next.replaceAll(
    '!this.allowInsecureRequest && this.accessoryInfo.paired()',
    '!this._allowInsecureForConnection(connection) && this.accessoryInfo.paired()'
  );
  next = next.replaceAll(
    '!this.allowInsecureRequest && !connection.isAuthenticated()',
    '!this._allowInsecureForConnection(connection) && !connection.isAuthenticated()'
  );
  next = next.replaceAll(
    '!(this.allowInsecureRequest && authorizationBuffer',
    '!(this._allowInsecureForConnection(connection) && authorizationBuffer'
  );
  return `${HAP_LOCALHOST_INSECURE_MARKER}\n${next}`;
}

export function transformBraviaLocalhostSecurityJs(source) {
  if (typeof source !== 'string' || !source.includes('this.webServer = http.createServer')) {
    throw new Error('Unexpected homebridge-bravia-enhanced web server layout.');
  }
  if (source.includes(BRAVIA_LOCALHOST_PATCH_MARKER)) return source;

  let next = source.replace(/\r\n/g, '\n');
  next = next.replace(
    '    this.webServer = http.createServer((req, res) => {',
    `    this.webServer = http.createServer((req, res) => {
      const _ra = String(req.socket?.remoteAddress || '');
      const _loopback = _ra === '127.0.0.1' || _ra === '::1' || _ra === '::ffff:127.0.0.1';
      const _host = String(req.headers?.host || '').trim().toLowerCase();
      const _port = self.channelSelectorPort;
      const _validHost = _host === 'localhost:' + _port || _host === '127.0.0.1:' + _port || _host === '[::1]:' + _port || _host === 'localhost' || _host === '127.0.0.1';
      const _origin = String(req.headers?.origin || '').trim().toLowerCase();
      const _validOrigin = !_origin || _origin === 'http://localhost:' + _port || _origin === 'http://127.0.0.1:' + _port || _origin === 'http://[::1]:' + _port;
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (!_loopback || !_validHost || (req.method !== 'GET' && req.method !== 'HEAD' && !_validOrigin)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: localhost access only.');
        return;
      }`
  );
  next = next.replace(
    "this.webServer.listen(this.channelSelectorPort, '0.0.0.0', () => {",
    "this.webServer.listen(this.channelSelectorPort, '127.0.0.1', () => {"
  );
  return `${BRAVIA_LOCALHOST_PATCH_MARKER}\n${next}`;
}

export function configureSonyBraviaButtons(configObj, { enable = true } = {}) {
  if (!configObj || typeof configObj !== 'object' || Array.isArray(configObj)) {
    throw new Error('Homebridge config must be a JSON object.');
  }
  const platforms = Array.isArray(configObj.platforms) ? configObj.platforms.map(p => (p && typeof p === 'object' ? { ...p } : p)) : [];
  const braviaIdx = platforms.findIndex(p => p && p.platform === 'BraviaPlatform');
  if (braviaIdx < 0) {
    throw new Error('BraviaPlatform is not configured yet. Run start-mac.command or start-windows.ps1 with your Sony TV powered on first.');
  }
  const bravia = { ...platforms[braviaIdx] };
  const tvs = Array.isArray(bravia.tvs) ? bravia.tvs.map(tv => {
    if (!tv || typeof tv !== 'object') return tv;
    if (enable) {
      return {
        ...tv,
        soundoutput: tv.soundoutput || 'speaker',
        volumeAccessory: true,
        volumeAccessoryType: tv.volumeAccessoryType || 'fan',
        muteSwitch: true,
        volumeUI: tv.volumeUI !== false,
        functionsAccessory: true
      };
    }
    return {
      ...tv,
      volumeAccessory: false,
      muteSwitch: false,
      functionsAccessory: false
    };
  }) : [];
  bravia.tvs = tvs;
  platforms[braviaIdx] = bravia;
  return {
    ...configObj,
    platforms
  };
}

export function transformBraviaIndexJs(source) {
  if (typeof source !== 'string' || !source.includes('const VIRTUAL_INPUTS = [')) {
    throw new Error('Unexpected homebridge-bravia-enhanced index.js layout.');
  }
  if (source.includes(SONY_BUTTONS_PATCH_MARKER)) return source;

  let next = source.replace(/\r\n/g, '\n');

  next = next.replace(
    `const VIRTUAL_INPUTS = [
  { name: 'Teletext', uri: 'ircc:Teletext' },`,
    `const VIRTUAL_INPUTS = [
  { name: 'Nav Up', uri: 'ircc:Up', alwaysButton: true },
  { name: 'Nav Down', uri: 'ircc:Down', alwaysButton: true },
  { name: 'Nav Left', uri: 'ircc:Left', alwaysButton: true },
  { name: 'Nav Right', uri: 'ircc:Right', alwaysButton: true },
  { name: 'Select OK', uri: 'ircc:Confirm', alwaysButton: true },
  { name: 'Back', uri: 'ircc:Return', alwaysButton: true },
  { name: 'Exit', uri: 'ircc:Exit', alwaysButton: true },
  { name: 'Volume Up', uri: 'ircc:VolumeUp', alwaysButton: true },
  { name: 'Volume Down', uri: 'ircc:VolumeDown', alwaysButton: true },
  { name: 'Mute Toggle', uri: 'ircc:Mute', alwaysButton: true },
  { name: 'Play', uri: 'ircc:Play', alwaysButton: true },
  { name: 'Pause', uri: 'ircc:Pause', alwaysButton: true },
  { name: 'Stop', uri: 'ircc:Stop', alwaysButton: true },
  { name: 'Rewind', uri: 'ircc:Rewind', alwaysButton: true },
  { name: 'Fast Forward', uri: 'ircc:Forward', alwaysButton: true },
  { name: 'Previous Track', uri: 'ircc:Prev', alwaysButton: true },
  { name: 'Next Track', uri: 'ircc:Next', alwaysButton: true },
  { name: 'Teletext', uri: 'ircc:Teletext' },`
  );

  next = next.replace(
    `const IRCC_FALLBACK = {
  Teletext: 'AAAAAQAAAAEAAAA/Aw==',`,
    `const IRCC_FALLBACK = {
  Up: 'AAAAAQAAAAEAAAB0Aw==',
  Down: 'AAAAAQAAAAEAAAB1Aw==',
  Left: 'AAAAAQAAAAEAAAA0Aw==',
  Right: 'AAAAAQAAAAEAAAAzAw==',
  Confirm: 'AAAAAQAAAAEAAABlAw==',
  Return: 'AAAAAgAAAJcAAAAjAw==',
  Exit: 'AAAAAQAAAAEAAABjAw==',
  VolumeUp: 'AAAAAQAAAAEAAAASAw==',
  VolumeDown: 'AAAAAQAAAAEAAAATAw==',
  Mute: 'AAAAAQAAAAEAAAAUAw==',
  Play: 'AAAAAgAAAJcAAAAaAw==',
  Pause: 'AAAAAgAAAJcAAAAZAw==',
  Stop: 'AAAAAgAAAJcAAAAYAw==',
  Rewind: 'AAAAAgAAAJcAAAAbAw==',
  Forward: 'AAAAAgAAAJcAAAAcAw==',
  Prev: 'AAAAAgAAAJcAAAA8Aw==',
  Next: 'AAAAAgAAAJcAAAA9Aw==',
  Teletext: 'AAAAAQAAAAEAAAA/Aw==',`
  );

  next = next.replace(
    `  _initSideAccessories() {
    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;
    const full = this._readFullScanCache();
    const selUris = this.getSelectedChannelUris();
    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;
    this._refreshSideAccessories(full, picked);
  }`,
    `  _initSideAccessories() {
    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;
    const full = this._readFullScanCache();
    if (this.functionsAccessory && !full.some((c) => Array.isArray(c) && String(c[1] || '').indexOf('ircc:') === 0)) {
      VIRTUAL_INPUTS.forEach((v) => {
        if (!v.needs) full.push([v.name, v.uri, Characteristic.InputSourceType.OTHER]);
      });
    }
    const selUris = this.getSelectedChannelUris();
    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;
    this._refreshSideAccessories(full, picked);
  }`
  );

  next = next.replace(
    'if (keys && !keys[key]) return;',
    'if (keys && !keys[key] && !v.alwaysButton) return;'
  );

  next = next.replace(
    'if (this.power) this.sendRemoteFunction(key);',
    'this.sendRemoteFunction(key);'
  );

  return `${SONY_BUTTONS_PATCH_MARKER}\n${next}`;
}
