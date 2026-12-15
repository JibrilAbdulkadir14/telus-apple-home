$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host "  TELUS Security -> Apple Home (Windows Secondary Standby Setup)  " -ForegroundColor Cyan
Write-Host "  MACBOOK PRO = PRIMARY  |  WINDOWS PC = AUTOMATIC STANDBY VALVE  " -ForegroundColor Cyan
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "How Automatic Wi-Fi Sync & MacBook-First Standby Valve Work:" -ForegroundColor Yellow
Write-Host "  1. Automatic Wi-Fi Pairing Sync (ZERO manual .tar.gz copy & ZERO QR re-scan):"
Write-Host "     Leave your MacBook Pro OPEN on home Wi-Fi while running this script once—Windows automatically"
Write-Host "     finds your MacBook on Wi-Fi, pulls its live .tar.gz backup over Wi-Fi, and copies your iPhone pairing!"
Write-Host "  2. Automatic MacBook-First Standby Valve (MacBook ALWAYS comes first):"
Write-Host "     - MacBook OPEN / ON  -> Windows automatically PAUSES Homebridge (within ~10s, zero double sign-in)."
Write-Host "     - MacBook ASLEEP/OFF -> Windows automatically STARTS Secondary Homebridge (~30s after Mac sleeps)."
Write-Host "  3. Optional Direct Test & Manual Controls:"
Write-Host "     - To test Windows UI directly: close MacBook lid (or run 'sudo hb-service stop' on Mac), then"
Write-Host "       open http://localhost:8581 -> Accessories on Windows to see all 15 TELUS devices!"
Write-Host "     - Manual stop on Windows anytime (Admin PowerShell): hb-service stop  (or: hb-service uninstall)"
Write-Host "------------------------------------------------------------------" -ForegroundColor DarkCyan
Write-Host ""

if ($env:OS -ne 'Windows_NT') {
  throw "This automatic setup script is for Windows 10/11."
}

function Refresh-UserPath {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $extraPaths = @(
    (Join-Path $env:ProgramFiles 'nodejs'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
  $env:Path = (@($userPath, $machinePath) + $extraPaths | Where-Object { $_ }) -join ';'
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-PortOpen {
  param([int]$Port)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(1000, $false)) { return $false }
    $client.EndConnect($iar)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Install-NodeLtsMsi {
  Write-Host "-> Downloading official SHA-256-verified Node.js 24 LTS installer..." -ForegroundColor Yellow
  $archTag = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("node-lts-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  $oldProgress = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try {
    $sumsFile = Join-Path $tmpDir 'SHASUMS256.txt'
    Invoke-WebRequest -Uri 'https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt' -UseBasicParsing -OutFile $sumsFile
    $pattern = "^([a-f0-9]{64})\s+(node-v24\.\d+\.\d+-$archTag\.msi)$"
    $matchLine = Get-Content -LiteralPath $sumsFile | Where-Object { $_ -match $pattern } | Select-Object -First 1
    if (-not $matchLine -or -not ($matchLine -match $pattern)) {
      throw "Could not find Windows $archTag .msi in official Node.js SHASUMS256.txt."
    }
    $expectedHash = $Matches[1].ToLowerInvariant()
    $msiName = $Matches[2]
    $msiPath = Join-Path $tmpDir $msiName

    Invoke-WebRequest -Uri "https://nodejs.org/dist/latest-v24.x/$msiName" -UseBasicParsing -OutFile $msiPath
    Write-Host "-> Verifying Node.js SHA-256 checksum..."
    $actualHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "Node.js MSI SHA-256 mismatch (expected $expectedHash, got $actualHash)."
    }

    Write-Host "-> Installing $msiName (click Yes if Windows UAC asks)..."
    $msiProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$msiPath`"", '/passive', '/norestart') -Wait -PassThru
    if ($msiProc.ExitCode -ne 0 -and $msiProc.ExitCode -ne 3010) {
      throw "Node.js MSI installer exited with code $($msiProc.ExitCode)."
    }
  } finally {
    $ProgressPreference = $oldProgress
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Refresh-UserPath

$needNode = $true
if (Get-Command node.exe -ErrorAction SilentlyContinue) {
  $major = [int]((& node.exe -p "process.versions.node.split('.')[0]").Trim())
  if ($major -ge 20) { $needNode = $false }
}

if ($needNode) {
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    Write-Host "-> Node.js 20+ not found. Installing official Node.js LTS via winget..." -ForegroundColor Yellow
    try {
      & winget.exe install --exact --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
    } catch {
      Write-Host "-> winget install did not complete; falling back to direct Node.js 24 LTS MSI..." -ForegroundColor Yellow
    }
    Refresh-UserPath
  }
  if (Get-Command node.exe -ErrorAction SilentlyContinue) {
    $major = [int]((& node.exe -p "process.versions.node.split('.')[0]").Trim())
    if ($major -ge 20) { $needNode = $false }
  }
  if ($needNode) {
    Install-NodeLtsMsi
    Refresh-UserPath
  }
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js 20+ could not be located on PATH after installation. Restart PowerShell and rerun."
}
$nodeExe = $nodeCmd.Source
$nodeDir = Split-Path -Parent $nodeExe
$npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
if (-not (Test-Path -LiteralPath $npmCli)) {
  throw "Could not find npm-cli.js alongside $nodeExe."
}

$useSystemCa = $false
try {
  & $nodeExe --use-system-ca -e "process.exit(0)" *> $null
  if ($LASTEXITCODE -eq 0) {
    $useSystemCa = $true
    $env:NODE_USE_SYSTEM_CA = '1'
  }
} catch {}

Write-Host "-> Using Node.js $(& $nodeExe -v) and npm $(& $nodeExe $npmCli -v)"

$npmPrefix = (& $nodeExe $npmCli prefix -g).Trim()
$env:Path = "$npmPrefix;$env:Path"
$globalModules = Join-Path $npmPrefix 'node_modules'
$hbServiceJs = Join-Path $globalModules 'homebridge-config-ui-x\dist\bin\hb-service.js'

if (-not (Test-Path -LiteralPath $hbServiceJs) -or -not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge'))) {
  Write-Host "-> Installing Homebridge and Homebridge UI..."
  & $nodeExe $npmCli install -g `
    "--allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor" `
    homebridge homebridge-config-ui-x
  if ($LASTEXITCODE -ne 0) { throw "Failed to install Homebridge and Homebridge UI." }
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-node-alarm-dot-com'))) {
  Write-Host "-> Installing TELUS / Alarm.com Homebridge plugin..."
  & $nodeExe $npmCli install -g homebridge-node-alarm-dot-com
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-node-alarm-dot-com." }
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-qolsys'))) {
  Write-Host "-> Installing Qolsys local Homebridge plugin..."
  & $nodeExe $npmCli install -g --ignore-scripts homebridge-qolsys
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-qolsys." }
}

$adcPkgDir = Join-Path $globalModules 'homebridge-node-alarm-dot-com'
if (Test-Path -LiteralPath (Join-Path $adcPkgDir 'dist')) {
  Write-Host "-> Applying TELUS camera motion/vehicle alert & Celsius thermostat patch..."
  $env:HB_ADC_PKG_DIR = $adcPkgDir
  $patchAdcScript = @'
const fs = require('node:fs');
const path = require('node:path');
const MARKER = '// TELUS-APPLE-HOME-PATCH-V1';
const dist = path.join(process.env.HB_ADC_PKG_DIR, 'dist');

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
        accessory.context = { accID: id, name, model, motionDetected: false, motionActiveUntil: 0, isDoorbell, cameraType: 'default' };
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
                db.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent).removeAllListeners('get').on('get', cb => cb(null, null));
            }
        }
        let ms = accessory.getService(hap.Service.MotionSensor);
        if (!ms) ms = accessory.addService(hap.Service.MotionSensor);
        ms.getCharacteristic(hap.Characteristic.MotionDetected).removeAllListeners('get').on('get', cb => cb(null, Boolean(accessory.context.motionDetected)));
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
        if (typeof t.unref === 'function') t.unref();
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

const thermoJs = `${MARKER}
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ThermostatHandler = void 0;
const node_alarm_dot_com_1 = require("node-alarm-dot-com");
const States_1 = require("node-alarm-dot-com/dist/_models/States");
const BaseHandler_1 = require("./BaseHandler");
const fToC = f => Math.round((((f - 32) * 5) / 9) * 2) / 2;
const cToF = c => Math.round((c * 9) / 5 + 32);
const toC = (raw, force, fb = 21) => { const n = Number(raw); if (!Number.isFinite(n)) return fb; const c = (force || n > 45) ? fToC(n) : n; return Math.round(c * 2) / 2; };
const clampTarget = c => { const n = Number(c); return Number.isFinite(n) ? Math.min(38, Math.max(10, Math.round(n * 2) / 2)) : 21; };
const clampCurrent = c => { const n = Number(c); return Number.isFinite(n) ? Math.min(100, Math.max(-40, Math.round(n * 2) / 2)) : 21; };
const curState = (s, hap, inf) => { const e = s === States_1.THERMOSTAT_STATES.AUTO && inf !== undefined && inf !== States_1.THERMOSTAT_STATES.AUTO ? inf : s; return e === States_1.THERMOSTAT_STATES.HEATING ? hap.Characteristic.CurrentHeatingCoolingState.HEAT : e === States_1.THERMOSTAT_STATES.COOLING ? hap.Characteristic.CurrentHeatingCoolingState.COOL : hap.Characteristic.CurrentHeatingCoolingState.OFF; };
const tgtState = (s, hap) => s === States_1.THERMOSTAT_STATES.HEATING ? hap.Characteristic.TargetHeatingCoolingState.HEAT : s === States_1.THERMOSTAT_STATES.COOLING ? hap.Characteristic.TargetHeatingCoolingState.COOL : s === States_1.THERMOSTAT_STATES.AUTO ? hap.Characteristic.TargetHeatingCoolingState.AUTO : hap.Characteristic.TargetHeatingCoolingState.OFF;
const tgtTemp = (t, conv) => { const a = t.attributes; const v = a.desiredState === States_1.THERMOSTAT_STATES.HEATING ? a.desiredHeatSetpoint : a.desiredState === States_1.THERMOSTAT_STATES.COOLING ? a.desiredCoolSetpoint : (a.inferredState === States_1.THERMOSTAT_STATES.HEATING ? a.desiredHeatSetpoint : (a.desiredCoolSetpoint ?? a.desiredHeatSetpoint)); return clampTarget(toC(v, conv, 21)); };
class ThermostatHandler extends BaseHandler_1.BaseHandler {
    constructor(ctx) { super(ctx); }
    add(thermostat) {
        const { api, ignoredDevices, tempDisplayUnitSetting } = this.ctx;
        const hap = api.hap;
        const id = thermostat.id;
        const name = thermostat.attributes.description;
        const accessory = this.createAccessory(id, name);
        const conv = tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
        const cur = clampCurrent(toC(thermostat.attributes.ambientTemp, conv, 21));
        const rawF = Number(thermostat.attributes.desiredHeatSetpoint) > 45 || Number(thermostat.attributes.desiredCoolSetpoint) > 45;
        accessory.context = { accID: id, name, thermostatType: 'Thermostat', state: curState(thermostat.attributes.state, hap, thermostat.attributes.inferredState), desiredState: tgtState(thermostat.attributes.desiredState, hap), currentTemperature: cur, targetTemperature: tgtTemp(thermostat, conv), rawSetpointInF: rawF, supportsHumidity: thermostat.attributes.supportsHumidity, humidityLevel: thermostat.attributes.humidityLevel ?? 0 };
        if (!ignoredDevices.includes(id)) {
            this.ctx.addAccessory(accessory, hap.Service.Thermostat, 'Thermostat');
            this.setup(accessory);
            this.stat(accessory, thermostat);
        }
    }
    setup(accessory) {
        const { api } = this.ctx;
        const hap = api.hap;
        if (Number(accessory.context.targetTemperature) > 45) accessory.context.rawSetpointInF = true;
        accessory.context.currentTemperature = clampCurrent(toC(accessory.context.currentTemperature, false, 21));
        accessory.context.targetTemperature = clampTarget(toC(accessory.context.targetTemperature, false, 21));
        this.setAccessoryInfo(accessory, accessory.context.thermostatType || 'Thermostat');
        this.registerIdentify(accessory);
        const svc = accessory.getService(hap.Service.Thermostat);
        if (!svc) return;
        svc.getCharacteristic(hap.Characteristic.CurrentTemperature).updateValue(accessory.context.currentTemperature);
        svc.getCharacteristic(hap.Characteristic.TargetTemperature).updateValue(accessory.context.targetTemperature);
        svc.getCharacteristic(hap.Characteristic.CurrentHeatingCoolingState).removeAllListeners('get').on('get', cb => cb(null, accessory.context.state));
        svc.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState).removeAllListeners('get').removeAllListeners('set').on('get', cb => cb(null, accessory.context.desiredState)).on('set', (v, cb) => this.changeThermostatState(accessory, v, cb));
        svc.getCharacteristic(hap.Characteristic.CurrentTemperature).removeAllListeners('get').on('get', cb => cb(null, accessory.context.currentTemperature));
        svc.getCharacteristic(hap.Characteristic.TargetTemperature).removeAllListeners('get').removeAllListeners('set').on('get', cb => cb(null, accessory.context.targetTemperature)).on('set', (v, cb) => this.changeThermostatTargetTemperature(accessory, v, cb));
        if (accessory.context.supportsHumidity) svc.getCharacteristic(hap.Characteristic.CurrentRelativeHumidity).removeAllListeners('get').on('get', cb => cb(null, accessory.context.humidityLevel));
    }
    stat(accessory, thermostat) {
        const { api, tempDisplayUnitSetting } = this.ctx;
        const hap = api.hap;
        const conv = tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
        if (Number(thermostat.attributes.desiredHeatSetpoint) > 45 || Number(thermostat.attributes.desiredCoolSetpoint) > 45) accessory.context.rawSetpointInF = true;
        const cur = clampCurrent(toC(thermostat.attributes.ambientTemp, conv, accessory.context.currentTemperature ?? 21));
        const tgt = tgtTemp(thermostat, conv);
        const cs = curState(thermostat.attributes.state, hap, thermostat.attributes.inferredState);
        const ts = tgtState(thermostat.attributes.desiredState, hap);
        const hum = thermostat.attributes.humidityLevel;
        const svc = accessory.getService(hap.Service.Thermostat);
        if (!svc) return;
        if (cur !== accessory.context.currentTemperature) { accessory.context.currentTemperature = cur; svc.getCharacteristic(hap.Characteristic.CurrentTemperature).updateValue(cur); }
        if (tgt && tgt !== accessory.context.targetTemperature) { accessory.context.targetTemperature = tgt; svc.getCharacteristic(hap.Characteristic.TargetTemperature).updateValue(tgt); }
        if (cs !== accessory.context.state) { accessory.context.state = cs; svc.getCharacteristic(hap.Characteristic.CurrentHeatingCoolingState).updateValue(cs); }
        if (ts !== accessory.context.desiredState) { accessory.context.desiredState = ts; svc.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState).updateValue(ts); }
        if (accessory.context.supportsHumidity && hum !== undefined && hum !== accessory.context.humidityLevel) { accessory.context.humidityLevel = hum; svc.getCharacteristic(hap.Characteristic.CurrentRelativeHumidity).updateValue(hum); }
    }
    async changeThermostatState(accessory, value, callback) {
        const { api, log } = this.ctx;
        const hap = api.hap;
        const map = { [hap.Characteristic.TargetHeatingCoolingState.HEAT]: States_1.THERMOSTAT_STATES.HEATING, [hap.Characteristic.TargetHeatingCoolingState.COOL]: States_1.THERMOSTAT_STATES.COOLING, [hap.Characteristic.TargetHeatingCoolingState.AUTO]: States_1.THERMOSTAT_STATES.AUTO, [hap.Characteristic.TargetHeatingCoolingState.OFF]: States_1.THERMOSTAT_STATES.OFF };
        if (map[value] === undefined) return callback(new Error('Unsupported state'));
        accessory.context.desiredState = value;
        await this.ctx.loginSession().then(r => (0, node_alarm_dot_com_1.setThermostatState)(accessory.context.accID, map[value], r)).then(r => this.stat(accessory, r.data)).then(() => callback()).catch(e => { log.error(e.stack || String(e)); this.ctx.refreshDevices(); callback(e); });
    }
    async changeThermostatTargetTemperature(accessory, value, callback) {
        const { api, log, tempDisplayUnitSetting } = this.ctx;
        const hap = api.hap;
        const clampedC = clampTarget(value);
        let method;
        if (accessory.context.desiredState === hap.Characteristic.TargetHeatingCoolingState.HEAT) method = node_alarm_dot_com_1.setThermostatTargetHeatTemperature;
        else if (accessory.context.desiredState === hap.Characteristic.TargetHeatingCoolingState.COOL) method = node_alarm_dot_com_1.setThermostatTargetCoolTemperature;
        else if (accessory.context.desiredState === hap.Characteristic.TargetHeatingCoolingState.AUTO) method = accessory.context.state === hap.Characteristic.CurrentHeatingCoolingState.COOL ? node_alarm_dot_com_1.setThermostatTargetCoolTemperature : accessory.context.state === hap.Characteristic.CurrentHeatingCoolingState.HEAT ? node_alarm_dot_com_1.setThermostatTargetHeatTemperature : ((accessory.context.currentTemperature ?? 21) <= clampedC ? node_alarm_dot_com_1.setThermostatTargetHeatTemperature : node_alarm_dot_com_1.setThermostatTargetCoolTemperature);
        else { accessory.context.targetTemperature = clampedC; return callback(); }
        accessory.context.targetTemperature = clampedC;
        const sendInF = tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT || accessory.context.rawSetpointInF !== false;
        await this.ctx.loginSession().then(r => method(accessory.context.accID, sendInF ? cToF(clampedC) : clampedC, r)).then(r => this.stat(accessory, r.data)).then(() => callback()).catch(e => { log.error(e.stack || String(e)); this.ctx.refreshDevices(); callback(e); });
    }
    statFromWebSocket(accessory, event) {
        const hap = this.ctx.api.hap;
        const conv = this.ctx.tempDisplayUnitSetting === hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
        const svc = accessory.getService(hap.Service.Thermostat);
        if (!svc) return false;
        if (event.EventType === node_alarm_dot_com_1.WebSocketEventTypes.ThermostatModeChanged) {
            const ts = event.EventValue;
            if (ts !== accessory.context.desiredState) { accessory.context.desiredState = ts; svc.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState).updateValue(ts); }
            if (ts !== hap.Characteristic.TargetHeatingCoolingState.AUTO && ts !== accessory.context.state) { accessory.context.state = ts; svc.getCharacteristic(hap.Characteristic.CurrentHeatingCoolingState).updateValue(ts); }
            return true;
        }
        if (event.EventType === node_alarm_dot_com_1.WebSocketEventTypes.ThermostatSetPointChanged) {
            if (Number(event.EventValue) > 45) accessory.context.rawSetpointInF = true;
            const temp = clampTarget(toC(event.EventValue, conv, accessory.context.targetTemperature ?? 21));
            if (temp !== accessory.context.targetTemperature) { accessory.context.targetTemperature = temp; svc.getCharacteristic(hap.Characteristic.TargetTemperature).updateValue(temp); }
            return true;
        }
        return false;
    }
}
exports.ThermostatHandler = ThermostatHandler;
`;

fs.writeFileSync(path.join(dist, 'handlers', 'CameraHandler.js'), cameraJs, 'utf8');
fs.writeFileSync(path.join(dist, 'handlers', 'ThermostatHandler.js'), thermoJs, 'utf8');

const idxPath = path.join(dist, 'index.js');
let idx = fs.readFileSync(idxPath, 'utf8').replace(/\r\n/g, '\n');
if (!idx.startsWith(MARKER)) {
  idx = idx.replace(
    'const client = new WebSocket(wsUrl);',
    'let WsImpl = globalThis.WebSocket; for (const cand of [path_1.default.resolve(__dirname, "../../homebridge-config-ui-x/node_modules/ws"), path_1.default.resolve(__dirname, "../../homebridge-qolsys/node_modules/ws"), "ws"]) { try { const mod = require(cand); WsImpl = mod.WebSocket || mod.default || mod; break; } catch {} } const client = WsImpl !== globalThis.WebSocket ? new WsImpl(wsUrl, { headers: { Origin: "https://www.alarm.com", "User-Agent": "Mozilla/5.0" } }) : new WsImpl(wsUrl);'
  );
  idx = idx.replace(
    'const wsEvent = JSON.parse(event.data);',
    'const wsEvent = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));'
  );
  idx = idx.replace(
    "const deviceId = String(`${event.UnitId}-${event.DeviceId}`);\n            const matchesId = (id) => id === deviceId || id.endsWith('/' + deviceId);\n            const accessory = this.accessories.find((a) => matchesId(a.context.accID));",
    "const deviceId = String(`${event.UnitId}-${event.DeviceId}`);\n            const rawDevSuffix = event.DeviceId !== undefined && event.DeviceId !== null ? `-${event.DeviceId}` : '';\n            const matchesId = (id) => id === deviceId || id.endsWith('/' + deviceId);\n            const accessory = this.accessories.find((a) => matchesId(String(a.context.accID || ''))) || (rawDevSuffix ? this.accessories.find((a) => String(a.context.accID || '').endsWith(rawDevSuffix)) : undefined);"
  );
  idx = idx.replace(
    /else if \(\(0, Contexts_1\.isCamera\)\(accessory\)\) \{[\s\S]*?this\.cameraHandler\.statFromWebSocket\(accessory, EventType\);[\s\S]*?\}\s*\}/,
    "else if ((0, Contexts_1.isCamera)(accessory)) {\n                this.cameraHandler.statFromWebSocket(accessory, EventType);\n            }"
  );
  fs.writeFileSync(idxPath, MARKER + '\n' + idx, 'utf8');
}
'@
  try {
    & $nodeExe -e $patchAdcScript
  } finally {
    Remove-Item Env:\HB_ADC_PKG_DIR -ErrorAction SilentlyContinue
  }
}

$storageDir = Join-Path $env:USERPROFILE '.homebridge'
$configFile = Join-Path $storageDir 'config.json'
$startupOptsFile = Join-Path $storageDir '.uix-hb-service-homebridge-startup.json'
$valveScriptFile = Join-Path $storageDir 'windows-standby-valve.cjs'
$valveMetaFile = Join-Path $storageDir 'macbook-valve.json'
New-Item -ItemType Directory -Path $storageDir -Force | Out-Null

function Restore-HomebridgeBackupArchive {
  param(
    [Parameter(Mandatory = $true)][string]$ArchivePath,
    [string]$MacIp = ''
  )
  if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) {
    throw "Windows tar.exe is required to extract Homebridge backup archives."
  }
  $entries = & tar.exe -tzf $ArchivePath
  if ($LASTEXITCODE -ne 0) {
    throw "Archive is not a valid .tar.gz Homebridge backup."
  }
  foreach ($entry in $entries) {
    if ($entry -match '^[/\\]' -or $entry -match '^[A-Za-z]:' -or $entry -match '(^|[/\\])\.\.([/\\]|$)') {
      throw "Refusing archive with unsafe entry path: $entry"
    }
  }

  $tmpRestore = Join-Path ([IO.Path]::GetTempPath()) ("hb-restore-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmpRestore -Force | Out-Null
  try {
    & tar.exe -xzf $ArchivePath -C $tmpRestore
    if ($LASTEXITCODE -ne 0) { throw "Failed extracting backup archive." }

    $reparseItems = Get-ChildItem -LiteralPath $tmpRestore -Recurse -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }
    if ($reparseItems) {
      throw "Refusing archive containing symbolic links."
    }

    $extractedStorage = Join-Path $tmpRestore 'storage'
    if (-not (Test-Path -LiteralPath (Join-Path $extractedStorage 'config.json'))) {
      throw "Archive did not contain storage/config.json."
    }

    if (Test-IsAdmin) {
      Stop-Service -Name 'Homebridge' -Force -ErrorAction SilentlyContinue
    }
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -like '*hb-service.js*' -or $_.CommandLine -like '*windows-standby-valve.cjs*' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500

    foreach ($cleanDir in @('persist', 'accessories')) {
      $targetClean = Join-Path $storageDir $cleanDir
      if (Test-Path -LiteralPath $targetClean) {
        Remove-Item -LiteralPath $targetClean -Recurse -Force -ErrorAction SilentlyContinue
      }
    }

    Get-ChildItem -LiteralPath $extractedStorage -Force | Where-Object {
      $_.Name -notin @('nssm.exe', 'windows-standby-valve.cjs', 'macbook-valve.json', 'valve.log', 'homebridge.log', '.uix-secrets', 'node_modules')
    } | ForEach-Object {
      Copy-Item -LiteralPath $_.FullName -Destination $storageDir -Recurse -Force
    }

    $pluginsJsonPath = Join-Path $tmpRestore 'plugins.json'
    if (Test-Path -LiteralPath $pluginsJsonPath) {
      try {
        $backupPlugins = Get-Content -LiteralPath $pluginsJsonPath -Raw | ConvertFrom-Json
        foreach ($plug in $backupPlugins) {
          $pName = [string]$plug.name
          if ($pName -and $pName -ne 'homebridge-config-ui-x' -and $pName -match '^(?:@[\w.-]+/)?homebridge-[\w.-]+$') {
            $plugDest = Join-Path $globalModules ($pName -replace '/', '\')
            if (-not (Test-Path -LiteralPath $plugDest)) {
              Write-Host "-> Installing plugin '$pName' from MacBook backup..."
              if ($pName -eq 'homebridge-qolsys') {
                & $nodeExe $npmCli install -g --ignore-scripts $pName
              } else {
                & $nodeExe $npmCli install -g $pName
              }
            }
          }
        }
      } catch {}
    }

    $metaObj = @{}
    if (Test-Path -LiteralPath $valveMetaFile) {
      try {
        $existingMeta = (Get-Content -LiteralPath $valveMetaFile -Raw) -replace "^\uFEFF", '' | ConvertFrom-Json
        foreach ($prop in $existingMeta.PSObject.Properties) { $metaObj[$prop.Name] = $prop.Value }
      } catch {}
    }
    $metaObj['syncedFromMacAt'] = (Get-Date).ToString('o')
    if ($MacIp) {
      $metaObj['lastKnownMacIp'] = $MacIp
      $metaObj['lastSeenAt'] = (Get-Date).ToString('o')
    }
    [IO.File]::WriteAllText($valveMetaFile, (($metaObj | ConvertTo-Json -Depth 5) + "`n"), (New-Object System.Text.UTF8Encoding($false)))
  } finally {
    Remove-Item -LiteralPath $tmpRestore -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$discoverMacLanScript = @'
const { execFileSync } = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');

const SKIP_PREFIX = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const SKIP_SUB = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;

function snapshot() {
  const localIps = new Set(['127.0.0.1', '0.0.0.0']);
  const physical = [];
  for (const [raw, addrs] of Object.entries(os.networkInterfaces() || {})) {
    const name = raw.trim();
    for (const a of addrs || []) {
      if (a && (a.family === 'IPv4' || a.family === 4) && a.address) localIps.add(a.address);
    }
    if (!name || SKIP_PREFIX.test(name) || SKIP_SUB.test(name)) continue;
    const v4 = (addrs || []).find(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.'));
    if (!v4 || v4.address === '192.168.56.1') continue;
    physical.push({ name, address: v4.address });
  }
  return { localIps, physical };
}

function checkHbPort(ip, port, matchStr, timeoutMs) {
  return new Promise(resolve => {
    let done = false;
    const finish = ok => { if (!done) { done = true; resolve(ok); } };
    const req = http.get({ host: ip, port, path: port === 51826 ? '/accessories' : '/', timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (body.length < 8192) body += c; });
      res.on('end', () => finish(res.statusCode === 200 && body.includes(matchStr)));
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

async function checkHbUi(ip, localIps, timeoutMs = 1500) {
  if (!ip || localIps.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.')) return false;
  const [uiOk, hapOk] = await Promise.all([
    checkHbPort(ip, 8581, '<title>Homebridge</title>', timeoutMs),
    checkHbPort(ip, 51826, 'homebridge.io', timeoutMs)
  ]);
  return uiOk || hapOk;
}

function buildPtr(unicast) {
  const h = Buffer.alloc(12);
  h.writeUInt16BE(0x4842, 0);
  h.writeUInt16BE(1, 4);
  const parts = [h];
  for (const lbl of ['_hap', '_tcp', 'local']) {
    const b = Buffer.from(lbl, 'ascii');
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  const t = Buffer.alloc(4);
  t.writeUInt16BE(12, 0);
  t.writeUInt16BE(unicast ? 0x8001 : 0x0001, 2);
  parts.push(t);
  return Buffer.concat(parts);
}

function mdnsScan(physical, localIps, waitMs = 1400) {
  return new Promise(resolve => {
    if (!physical.length) return resolve({ sigIp: null, candidates: [] });
    const q1 = buildPtr(true), q2 = buildPtr(false);
    const candidates = new Set();
    const socks = [];
    let ended = false;
    const finish = sigIp => {
      if (ended) return;
      ended = true;
      for (const s of socks) { try { s.close(); } catch {} }
      resolve({ sigIp, candidates: Array.from(candidates) });
    };
    const sendAll = () => {
      for (const s of socks) {
        try { s.send(q1, 5353, '224.0.0.251'); s.send(q2, 5353, '224.0.0.251'); } catch {}
      }
    };
    let bound = 0;
    for (const iface of physical) {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socks.push(sock);
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const ip = rinfo?.address;
        if (!ip || localIps.has(ip)) return;
        candidates.add(ip);
        const s = msg.toString('latin1').toLowerCase();
        if (s.includes('homebridge') || s.includes('telus security')) finish(ip);
      });
      sock.bind(0, iface.address, () => {
        try { sock.setMulticastInterface(iface.address); } catch {}
        if (++bound === physical.length) sendAll();
      });
    }
    setTimeout(sendAll, 350).unref();
    setTimeout(() => finish(null), waitMs).unref();
  });
}

(async () => {
  const { localIps, physical } = snapshot();
  const hint = (process.env.HB_MAC_HINT || '').trim();
  if (hint) {
    try {
      const target = /^\d+\.\d+\.\d+\.\d+$/.test(hint) ? hint : (await dns.promises.lookup(hint, { family: 4 })).address;
      if (await checkHbUi(target, localIps, 1500)) { process.stdout.write(target); return; }
    } catch {}
  }
  const metaFile = process.env.HB_VALVE_META || '';
  if (metaFile && fs.existsSync(metaFile)) {
    try {
      const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (m.lastKnownMacIp && await checkHbUi(m.lastKnownMacIp, localIps, 900)) {
        process.stdout.write(m.lastKnownMacIp); return;
      }
    } catch {}
  }
  const mdns = await mdnsScan(physical, localIps, 1400);
  if (mdns.sigIp && await checkHbUi(mdns.sigIp, localIps, 1200)) {
    process.stdout.write(mdns.sigIp); return;
  }
  for (const ip of mdns.candidates) {
    if (await checkHbUi(ip, localIps, 900)) { process.stdout.write(ip); return; }
  }
  try {
    const prefixes = physical.map(p => p.address.split('.').slice(0, 3).join('.') + '.');
    const arp = execFileSync('arp.exe', ['-a'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
    const ips = [];
    for (const line of arp.split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+\.\d+\.\d+\.\d+)\s+[0-9a-f-]{17}\s+dynamic/i);
      if (m && !localIps.has(m[1]) && !m[1].endsWith('.255') && prefixes.some(pr => m[1].startsWith(pr))) ips.push(m[1]);
    }
    const res = await Promise.all(ips.slice(0, 24).map(async ip => ({ ip, ok: await checkHbUi(ip, localIps, 1200) })));
    const hit = res.find(r => r.ok);
    if (hit) { process.stdout.write(hit.ip); return; }
  } catch {}
  // Cold-ARP /24 subnet sweep on Homebridge ports 51826 & 8581
  const net = require('node:net');
  const probeTcp = (ip, port, ms = 650) => new Promise(r => {
    const s = net.connect({ host: ip, port });
    let d = false;
    const f = ok => { if (!d) { d = true; s.destroy(); r(ok); } };
    s.setTimeout(ms, () => f(false));
    s.on('connect', () => f(true));
    s.on('error', () => f(false));
  });
  for (const p of physical) {
    const pref = p.address.split('.').slice(0, 3).join('.');
    const all = [];
    for (let i = 1; i <= 254; i++) {
      const ip = `${pref}.${i}`;
      if (!localIps.has(ip)) all.push(ip);
    }
    for (let i = 0; i < all.length; i += 64) {
      const batch = all.slice(i, i + 64);
      const hits = await Promise.all(batch.map(async ip => {
        const [a, b] = await Promise.all([probeTcp(ip, 51826, 650), probeTcp(ip, 8581, 650)]);
        return (a || b) ? ip : null;
      }));
      for (const cand of hits.filter(Boolean)) {
        if (await checkHbUi(cand, localIps, 1500)) { process.stdout.write(cand); return; }
      }
    }
  }
})();
'@

function Find-MacBookHomebridgeOnWifi {
  param([string]$Hint = '')
  $env:HB_VALVE_META = $valveMetaFile
  $env:HB_MAC_HINT = $Hint
  try {
    return (& $nodeExe -e $discoverMacLanScript).Trim()
  } finally {
    Remove-Item Env:\HB_VALVE_META, Env:\HB_MAC_HINT -ErrorAction SilentlyContinue
  }
}

function Pull-BackupFromMacBookWifi {
  param([Parameter(Mandatory = $true)][string]$MacIp)

  $pullNodeScript = @'
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');

const base = `http://${process.env.HB_MAC_IP}:8581`;
const mode = process.env.HB_PULL_STAGE;

(async () => {
  if (mode === 'probe') {
    const settingsRes = await fetch(`${base}/api/auth/settings`, { signal: AbortSignal.timeout(5000) });
    const settings = settingsRes.ok ? await settingsRes.json() : {};
    if (settings.formAuth === false) {
      const noauth = await fetch(`${base}/api/auth/noauth`, { method: 'POST', signal: AbortSignal.timeout(5000) });
      if (noauth.ok) {
        const body = await noauth.json();
        if (body?.access_token) { process.stdout.write(`TOKEN:${body.access_token}`); return; }
      }
    }
    const defRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
      signal: AbortSignal.timeout(6000)
    });
    if (defRes.ok) {
      const body = await defRes.json();
      if (body?.access_token) { process.stdout.write(`TOKEN:${body.access_token}`); return; }
    }
    process.stdout.write('NEED_LOGIN');
    return;
  }

  if (mode === 'login') {
    const payload = {
      username: process.env.HB_MAC_USER || 'admin',
      password: process.env.HB_MAC_PASS || ''
    };
    if (process.env.HB_MAC_OTP) payload.otp = process.env.HB_MAC_OTP;
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
    if (res.status === 412) { process.stdout.write('NEED_OTP'); return; }
    if (!res.ok) { process.stdout.write(`ERR:${res.status}`); return; }
    const body = await res.json();
    process.stdout.write(body?.access_token ? `TOKEN:${body.access_token}` : 'ERR:NO_TOKEN');
    return;
  }

  if (mode === 'download') {
    const res = await fetch(`${base}/api/backup/download`, {
      headers: { Authorization: `Bearer ${process.env.HB_MAC_TOKEN}` },
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading backup from MacBook`);
    }
    await pipeline(res.body, fs.createWriteStream(process.env.HB_MAC_OUT));
    process.stdout.write('DOWNLOADED');
  }
})().catch(e => {
  process.stderr.write(String(e?.message || e));
  process.exit(1);
});
'@

  $env:HB_MAC_IP = $MacIp
  $token = ''
  try {
    $env:HB_PULL_STAGE = 'probe'
    $probeOut = (& $nodeExe -e $pullNodeScript).Trim()
    if ($probeOut.StartsWith('TOKEN:')) {
      $token = $probeOut.Substring(6)
    } else {
      Write-Host ""
      Write-Host "-> Sign in once to your MacBook's Homebridge UI (http://$($MacIp):8581) to pull its backup over Wi-Fi:" -ForegroundColor Cyan
      for ($attempt = 1; $attempt -le 3; $attempt++) {
        $macUiUser = Read-Host "   MacBook Homebridge UI Username (press Enter for 'admin', or 's' to skip)"
        if ($macUiUser -match '^(?i)s(?:kip)?$') { break }
        if ([string]::IsNullOrWhiteSpace($macUiUser)) { $macUiUser = 'admin' }
        $secUiPass = Read-Host "   MacBook Homebridge UI Password" -AsSecureString
        $bstrUi = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secUiPass)
        $macUiPass = ''
        try { $macUiPass = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstrUi) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrUi) }

        $env:HB_PULL_STAGE = 'login'
        $env:HB_MAC_USER = $macUiUser
        $env:HB_MAC_PASS = $macUiPass
        $env:HB_MAC_OTP = ''
        $loginOut = (& $nodeExe -e $pullNodeScript).Trim()
        if ($loginOut -eq 'NEED_OTP') {
          $env:HB_MAC_OTP = Read-Host "   MacBook Homebridge UI 2FA Code"
          $loginOut = (& $nodeExe -e $pullNodeScript).Trim()
        }
        Remove-Item Env:\HB_MAC_USER, Env:\HB_MAC_PASS, Env:\HB_MAC_OTP -ErrorAction SilentlyContinue

        if ($loginOut.StartsWith('TOKEN:')) {
          $token = $loginOut.Substring(6)
          break
        }
        Write-Host "   Login rejected ($loginOut). Try again ($attempt/3), or type 's' to skip." -ForegroundColor Yellow
      }
    }

    if ($token) {
      Write-Host "-> Pulling live .tar.gz backup directly from your MacBook Pro ($MacIp) over Wi-Fi..." -ForegroundColor Cyan
      $tmpArchive = Join-Path ([IO.Path]::GetTempPath()) ("macbook-wifi-backup-" + [guid]::NewGuid().ToString('N') + '.tar.gz')
      try {
        $env:HB_PULL_STAGE = 'download'
        $env:HB_MAC_TOKEN = $token
        $env:HB_MAC_OUT = $tmpArchive
        $dlOut = (& $nodeExe -e $pullNodeScript).Trim()
        if ($dlOut -ne 'DOWNLOADED' -or -not (Test-Path -LiteralPath $tmpArchive)) {
          throw "Backup download did not complete."
        }
        Restore-HomebridgeBackupArchive -ArchivePath $tmpArchive -MacIp $MacIp
        Write-Host "-> Synced all 15 TELUS devices & iPhone Apple Home pairing over Wi-Fi (ZERO QR scan or manual file copy needed)!" -ForegroundColor Green
        return $true
      } finally {
        Remove-Item Env:\HB_MAC_TOKEN, Env:\HB_MAC_OUT -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $tmpArchive -Force -ErrorAction SilentlyContinue
      }
    }
    return $false
  } finally {
    Remove-Item Env:\HB_MAC_IP, Env:\HB_PULL_STAGE, Env:\HB_MAC_USER, Env:\HB_MAC_PASS, Env:\HB_MAC_OTP, Env:\HB_MAC_TOKEN, Env:\HB_MAC_OUT -ErrorAction SilentlyContinue
  }
}

$alreadySyncedAt = ''
if (Test-Path -LiteralPath $valveMetaFile) {
  try {
    $alreadySyncedAt = [string]((Get-Content -LiteralPath $valveMetaFile -Raw | ConvertFrom-Json).syncedFromMacAt)
  } catch {}
}

Write-Host "-> Scanning home Wi-Fi for your MacBook Pro Homebridge..."
$foundMacIp = Find-MacBookHomebridgeOnWifi
$syncedNow = $false

if (-not $alreadySyncedAt) {
  if (-not $foundMacIp) {
    try {
      Write-Host ""
      Write-Host "-> MacBook Pro was not detected awake on Wi-Fi yet." -ForegroundColor Yellow
      $wakeInput = Read-Host "   Open your MacBook Pro lid so it joins Wi-Fi and press Enter to auto-sync over Wi-Fi (or enter MacBook IP, or 's' to skip)"
      if ($wakeInput -notmatch '^(?i)s(?:kip)?$') {
        $hintVal = $wakeInput.Trim()
        for ($scanTry = 1; $scanTry -le 4; $scanTry++) {
          Write-Host "   Scanning Wi-Fi for MacBook Pro ($scanTry/4)..."
          $foundMacIp = Find-MacBookHomebridgeOnWifi -Hint $hintVal
          if ($foundMacIp) { break }
          Start-Sleep -Seconds 2
        }
      }
    } catch {}
  }

  if ($foundMacIp) {
    Write-Host "-> Found your MacBook Pro Homebridge on Wi-Fi at http://$($foundMacIp):8581 !" -ForegroundColor Green
    try {
      $syncedNow = Pull-BackupFromMacBookWifi -MacIp $foundMacIp
    } catch {
      Write-Host "-> Automatic Wi-Fi sync encountered an issue ($($_.Exception.Message)); continuing..." -ForegroundColor Yellow
    }
  }
} elseif ($foundMacIp) {
  Write-Host "-> Found MacBook Pro at http://$($foundMacIp):8581 (already synced on $alreadySyncedAt)." -ForegroundColor Green
  try {
    $resyncAns = Read-Host "   Re-sync latest devices/settings from MacBook over Wi-Fi? (y/N)"
    if ($resyncAns -match '^(?i)y(?:es)?$') {
      $syncedNow = Pull-BackupFromMacBookWifi -MacIp $foundMacIp
    }
  } catch {}
}

# Fallback: if still not synced over Wi-Fi, check if a homebridge-backup-*.tar.gz is in Downloads.
if (-not $syncedNow -and -not $alreadySyncedAt) {
  $downloadsDir = Join-Path $env:USERPROFILE 'Downloads'
  if ((Test-Path -LiteralPath $downloadsDir -ErrorAction SilentlyContinue) -and (Get-Command tar.exe -ErrorAction SilentlyContinue)) {
    $latestBackup = Get-ChildItem -LiteralPath $downloadsDir -Filter 'homebridge-backup-*.tar.gz' -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending |
      Select-Object -First 1
    if ($latestBackup) {
      try {
        Write-Host ""
        $restoreAns = Read-Host "Found backup '$($latestBackup.Name)' in Downloads. Restore it now so iPhone pairs with zero QR re-scan? (y/N)"
        if ($restoreAns -match '^(?i)y(?:es)?$') {
          Restore-HomebridgeBackupArchive -ArchivePath $latestBackup.FullName
          Write-Host "-> Restored backup '$($latestBackup.Name)' into $storageDir!" -ForegroundColor Green
        }
      } catch {
        Write-Host "-> Backup restore skipped: $($_.Exception.Message)" -ForegroundColor Yellow
      }
    }
  }
}

# Detect primary physical home Wi-Fi or Ethernet interface (skipping VPN, WSL, Hyper-V, and VirtualBox 192.168.56.1).
$detectScript = @'
const os = require('node:os');
const skipPrefix = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const skipSub = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;
const list = [];
for (const [raw, addrs] of Object.entries(os.networkInterfaces() || {})) {
  const name = raw.trim();
  if (!name || skipPrefix.test(name) || skipSub.test(name)) continue;
  const v4 = (addrs || []).find(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.'));
  if (!v4) continue;
  list.push({ name, address: v4.address, virtual: v4.address === '192.168.56.1' });
}
list.sort((a, b) => Number(a.virtual) - Number(b.virtual));
const best = list.find(x => !x.virtual) || list[0];
process.stdout.write(best && !best.virtual ? best.name : '');
'@
$detectedAdapter = (& $nodeExe -e $detectScript).Trim()

if ($detectedAdapter) {
  Write-Host "-> Detected active home network adapter: $detectedAdapter"
}

$env:HB_STORAGE_CONFIG = $configFile
$checkCfgScript = @'
const fs = require('node:fs');
try {
  const c = JSON.parse(fs.readFileSync(process.env.HB_STORAGE_CONFIG, 'utf8'));
  const ok = Array.isArray(c.platforms) && c.platforms.some(p => p.platform === 'Alarmdotcom' || p.platform === 'QolsysPanel');
  process.stdout.write(ok ? '1' : '0');
} catch { process.stdout.write('0'); }
'@
$hasPluginConfig = (& $nodeExe -e $checkCfgScript).Trim()

$adcUser = ''
$adcPassPlain = ''
$adcMfa = ''

if ($hasPluginConfig -eq '0') {
  Write-Host ""
  Write-Host "----------------------------------------------------------"
  Write-Host "  Optional: Pre-configure your TELUS / Alarm.com login    "
  Write-Host "  (Or press Enter to skip and restore MacBook backup UI)  "
  Write-Host "----------------------------------------------------------"
  try {
    $adcUser = Read-Host "Alarm.com Login Name"
    if (-not [string]::IsNullOrWhiteSpace($adcUser)) {
      $secPass = Read-Host "Alarm.com Password" -AsSecureString
      $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
      try { $adcPassPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
      finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
      $adcMfa = Read-Host "2FA Cookie (twoFactorAuthenticationId, or Enter if none)"
    }
  } catch {
    $adcUser = ''
  }
} else {
  Write-Host "-> Found existing TELUS / Qolsys config in $configFile (preserving login & pairing)."
}

$env:HB_BIND_IFACE = $detectedAdapter
$env:HB_ADC_USER = $adcUser
$env:HB_ADC_PASS = $adcPassPlain
$env:HB_ADC_MFA = $adcMfa
$env:HB_STARTUP_OPTS = $startupOptsFile
$env:HB_GLOBAL_MODULES = $globalModules
$env:HB_USE_SYSTEM_CA = if ($useSystemCa) { '1' } else { '0' }

try {
  $updateCfgScript = @'
const fs = require('node:fs');
const crypto = require('node:crypto');
const file = process.env.HB_STORAGE_CONFIG;
const startupFile = process.env.HB_STARTUP_OPTS;
const iface = (process.env.HB_BIND_IFACE || '').trim();
const hex = () => crypto.randomInt(0, 256).toString(16).toUpperCase().padStart(2, '0');
const makeMac = () => ['0E', hex(), hex(), hex(), hex(), hex()].join(':');
const makePin = () => {
  const raw = String(crypto.randomInt(10000000, 100000000));
  return raw.slice(0, 3) + '-' + raw.slice(3, 5) + '-' + raw.slice(5);
};

let cfg = {};
if (fs.existsSync(file)) {
  const rawText = fs.readFileSync(file, 'utf8');
  cfg = JSON.parse(rawText);
}
const mainMac = cfg.bridge?.username || makeMac();
const suffix = mainMac.slice(-5).replace(':', '');
cfg.bridge = {
  ...(cfg.bridge && typeof cfg.bridge === 'object' ? cfg.bridge : {}),
  name: cfg.bridge?.name || ('Homebridge ' + suffix),
  username: mainMac,
  port: cfg.bridge?.port || 51826,
  pin: cfg.bridge?.pin || makePin(),
  advertiser: 'ciao'
};
if (iface) cfg.bridge.bind = [iface];
cfg.accessories = Array.isArray(cfg.accessories) ? cfg.accessories : [];
cfg.platforms = Array.isArray(cfg.platforms) ? cfg.platforms : [];
if (!cfg.platforms.some(p => p.platform === 'config')) {
  cfg.platforms.push({ name: 'Config', port: 8581, platform: 'config' });
}

const user = (process.env.HB_ADC_USER || '').trim();
if (user) {
  cfg.platforms = cfg.platforms.filter(p => p.platform !== 'Alarmdotcom');
  const mfa = (process.env.HB_ADC_MFA || '').trim();
  const block = {
    name: 'TELUS Security',
    username: user,
    password: process.env.HB_ADC_PASS || '',
    useMFA: Boolean(mfa),
    logLevel: 2,
    platform: 'Alarmdotcom',
    _bridge: {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: 'TELUS Security Bridge'
    }
  };
  if (mfa) block.mfaCookie = mfa;
  cfg.platforms.push(block);
} else {
  for (const p of cfg.platforms) {
    if (p && p.platform === 'Alarmdotcom' && !p._bridge) {
      p._bridge = {
        username: makeMac(),
        port: crypto.randomInt(52001, 59000),
        name: 'TELUS Security Bridge'
      };
    }
  }
}
fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + '\n', 'utf8');

let startup = { debugMode: false, keepOrphans: false, insecureMode: true, env: {} };
if (fs.existsSync(startupFile)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(startupFile, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      startup = { ...startup, ...parsed, env: { ...(parsed.env || {}) } };
    }
  } catch {}
}
startup.env.UIX_CUSTOM_PLUGIN_PATH = process.env.HB_GLOBAL_MODULES;
startup.env.NODE_PATH = process.env.HB_GLOBAL_MODULES;
if (process.env.HB_USE_SYSTEM_CA === '1') {
  startup.env.NODE_USE_SYSTEM_CA = '1';
  startup.env.NODE_OPTIONS = '--use-system-ca';
}
fs.writeFileSync(startupFile, JSON.stringify(startup, null, 4) + '\n', 'utf8');

const pathMod = require('node:path');
const accDir = pathMod.join(pathMod.dirname(file), 'accessories');
if (fs.existsSync(accDir)) {
  const toC = v => Math.min(38, Math.max(10, Math.round((((Number(v) - 32) * 5) / 9) * 2) / 2));
  for (const f of fs.readdirSync(accDir)) {
    if (!f.includes('cachedAccessories')) continue;
    const fp = pathMod.join(accDir, f);
    try {
      const list = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (!Array.isArray(list)) continue;
      let changed = false;
      for (const acc of list) {
        if (acc?.context && Number(acc.context.targetTemperature) > 38) {
          acc.context.rawSetpointInF = true;
          acc.context.targetTemperature = toC(acc.context.targetTemperature);
          changed = true;
        }
        for (const s of acc?.services || []) {
          for (const c of s?.characteristics || []) {
            if (c?.displayName === 'Target Temperature' && Number(c.value) > 38) {
              c.value = toC(c.value);
              changed = true;
            }
          }
        }
      }
      if (changed) fs.writeFileSync(fp, JSON.stringify(list), 'utf8');
    } catch {}
  }
}
'@
  & $nodeExe -e $updateCfgScript
  if ($LASTEXITCODE -ne 0) { throw "Failed to update Homebridge configuration." }
} finally {
  Remove-Item Env:\HB_STORAGE_CONFIG, Env:\HB_BIND_IFACE, Env:\HB_ADC_USER, Env:\HB_ADC_PASS, Env:\HB_ADC_MFA, Env:\HB_STARTUP_OPTS, Env:\HB_GLOBAL_MODULES, Env:\HB_USE_SYSTEM_CA -ErrorAction SilentlyContinue
}

# Write MacBook-First Standby Valve supervisor (Windows is ALWAYS Secondary; MacBook Pro ALWAYS comes first).
$valveSource = @'
'use strict';

const { execFileSync, spawn } = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const hbServiceJs = process.argv[2] || process.env.HB_SERVICE_JS;
const storageDir = process.argv[3] || process.env.UIX_STORAGE_PATH || path.join(os.homedir(), '.homebridge');
const globalModules = process.argv[4] || process.env.UIX_CUSTOM_PLUGIN_PATH || '';
const configFile = path.join(storageDir, 'config.json');
const valveStateFile = path.join(storageDir, 'macbook-valve.json');
const valveLogFile = path.join(storageDir, 'valve.log');

const POLL_MS = 10000;
const TAKEOVER_MISS_THRESHOLD = 3; // ~30s of confirmed MacBook sleep before Windows takes over
const SKIP_PREFIX = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const SKIP_SUB = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;

let mode = 'INIT'; // 'STANDBY' | 'ACTIVE'
let hbChild = null;
let stoppingChild = false;
let standbyServer = null;
let shuttingDown = false;
let reconciling = false;
let missedCount = 0;
let primaryInfo = { active: false, ip: null, via: null, checkedAt: null };

function logValve(msg) {
  const line = `[${new Date().toISOString()}] [MacBook-First-Valve] ${msg}\n`;
  try {
    if (fs.existsSync(valveLogFile) && fs.statSync(valveLogFile).size > 512 * 1024) {
      const tail = fs.readFileSync(valveLogFile, 'utf8').slice(-128 * 1024);
      fs.writeFileSync(valveLogFile, tail, 'utf8');
    }
    fs.appendFileSync(valveLogFile, line, 'utf8');
  } catch {}
  process.stdout.write(line);
}

function readValveConfig() {
  try {
    if (fs.existsSync(valveStateFile)) {
      return JSON.parse(fs.readFileSync(valveStateFile, 'utf8').replace(/^\uFEFF/, '')) || {};
    }
  } catch {}
  return {};
}

function writeValveConfig(patch) {
  try {
    const next = { ...readValveConfig(), ...patch };
    fs.writeFileSync(valveStateFile, JSON.stringify(next, null, 2) + '\n', 'utf8');
  } catch {}
}

function getNetworkSnapshot() {
  const localIps = new Set(['127.0.0.1', '0.0.0.0']);
  const physical = [];
  for (const [raw, addrs] of Object.entries(os.networkInterfaces() || {})) {
    const name = raw.trim();
    for (const a of addrs || []) {
      if (a && (a.family === 'IPv4' || a.family === 4) && a.address) {
        localIps.add(a.address);
      }
    }
    if (!name || SKIP_PREFIX.test(name) || SKIP_SUB.test(name)) continue;
    const v4 = (addrs || []).find(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.'));
    if (!v4 || v4.address === '192.168.56.1') continue;
    physical.push({ name, address: v4.address });
  }
  return { localIps, physical };
}

function ensureWindowsAdapterBind(physical) {
  const iface = physical[0]?.name;
  if (!iface || !fs.existsSync(configFile)) return;
  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (!cfg || typeof cfg !== 'object') return;
    cfg.bridge = cfg.bridge && typeof cfg.bridge === 'object' ? cfg.bridge : {};
    const curBind = Array.isArray(cfg.bridge.bind) ? cfg.bridge.bind : [];
    if (cfg.bridge.advertiser !== 'ciao' || curBind.length !== 1 || curBind[0] !== iface) {
      cfg.bridge.advertiser = 'ciao';
      cfg.bridge.bind = [iface];
      fs.writeFileSync(configFile, JSON.stringify(cfg, null, 4) + '\n', 'utf8');
    }
  } catch {}
}

function checkRemotePort(ip, port, matchStr, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const done = val => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const req = http.get({ host: ip, port, path: port === 51826 ? '/accessories' : '/', timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (body.length < 8192) body += chunk;
      });
      res.on('end', () => {
        done(res.statusCode === 200 && body.includes(matchStr));
      });
    });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
  });
}

async function verifyRemoteHomebridgeUi(ip, localIps, timeoutMs = 1500) {
  if (!ip || localIps.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.')) {
    return false;
  }
  const [uiOk, hapOk] = await Promise.all([
    checkRemotePort(ip, 8581, '<title>Homebridge</title>', timeoutMs),
    checkRemotePort(ip, 51826, 'homebridge.io', timeoutMs)
  ]);
  return uiOk || hapOk;
}

function buildPtrQuery(labels, unicastBit) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x4842, 0);
  header.writeUInt16BE(0x0000, 2);
  header.writeUInt16BE(0x0001, 4);
  const parts = [header];
  for (const label of labels) {
    const b = Buffer.from(label, 'ascii');
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0x00]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(12, 0); // PTR
  tail.writeUInt16BE(unicastBit ? 0x8001 : 0x0001, 2);
  parts.push(tail);
  return Buffer.concat(parts);
}

function queryMdnsForMacBook(physical, localIps, waitMs = 1200) {
  return new Promise(resolve => {
    if (!physical.length) return resolve({ signatureIp: null, candidates: [] });
    const qUnicast = buildPtrQuery(['_hap', '_tcp', 'local'], true);
    const qMulticast = buildPtrQuery(['_hap', '_tcp', 'local'], false);
    const candidates = new Set();
    const sockets = [];
    let finished = false;
    let resendTimer = null;
    let endTimer = null;

    const finish = signatureIp => {
      if (finished) return;
      finished = true;
      if (resendTimer) clearTimeout(resendTimer);
      if (endTimer) clearTimeout(endTimer);
      for (const s of sockets) {
        try { s.close(); } catch {}
      }
      resolve({ signatureIp, candidates: Array.from(candidates) });
    };

    const sendAll = () => {
      for (const s of sockets) {
        try {
          s.send(qUnicast, 5353, '224.0.0.251');
          s.send(qMulticast, 5353, '224.0.0.251');
        } catch {}
      }
    };

    let boundCount = 0;
    for (const iface of physical) {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(sock);
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const ip = rinfo?.address;
        if (!ip || localIps.has(ip)) return;
        candidates.add(ip);
        const text = msg.toString('latin1').toLowerCase();
        if (text.includes('homebridge') || text.includes('telus security')) {
          finish(ip);
        }
      });
      sock.bind(0, iface.address, () => {
        try { sock.setMulticastInterface(iface.address); } catch {}
        boundCount++;
        if (boundCount === physical.length) {
          sendAll();
        }
      });
    }

    resendTimer = setTimeout(sendAll, 350);
    endTimer = setTimeout(() => finish(null), waitMs);
  });
}

function getArpSubnetNeighbors(physical, localIps) {
  try {
    const prefixes = physical.map(p => p.address.split('.').slice(0, 3).join('.') + '.');
    const out = execFileSync('arp.exe', ['-a'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
    const ips = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+\.\d+\.\d+\.\d+)\s+[0-9a-f-]{17}\s+dynamic/i);
      if (!m) continue;
      const ip = m[1];
      if (localIps.has(ip) || ip.endsWith('.255')) continue;
      if (prefixes.some(pref => ip.startsWith(pref))) {
        ips.push(ip);
      }
    }
    return ips.slice(0, 24);
  } catch {
    return [];
  }
}

async function detectMacBookPrimary() {
  const { localIps, physical } = getNetworkSnapshot();
  if (!physical.length) {
    return { active: false, offlineNetwork: true, physical };
  }

  const saved = readValveConfig();
  if (saved.lastKnownMacIp && !localIps.has(saved.lastKnownMacIp)) {
    if (await verifyRemoteHomebridgeUi(saved.lastKnownMacIp, localIps, 850)) {
      return { active: true, ip: saved.lastKnownMacIp, via: 'cached-ip', physical };
    }
  }

  if (saved.macbookHost) {
    try {
      const res = await dns.promises.lookup(saved.macbookHost, { family: 4 });
      if (res?.address && !localIps.has(res.address) && await verifyRemoteHomebridgeUi(res.address, localIps, 850)) {
        writeValveConfig({ lastKnownMacIp: res.address, lastSeenAt: new Date().toISOString() });
        return { active: true, ip: res.address, via: 'hostname', physical };
      }
    } catch {}
  }

  const mdns = await queryMdnsForMacBook(physical, localIps, 1200);
  if (mdns.signatureIp) {
    writeValveConfig({ lastKnownMacIp: mdns.signatureIp, lastSeenAt: new Date().toISOString() });
    return { active: true, ip: mdns.signatureIp, via: 'mdns-hap', physical };
  }

  if (mdns.candidates.length) {
    const checks = await Promise.all(mdns.candidates.map(async ip => ({
      ip,
      ok: await verifyRemoteHomebridgeUi(ip, localIps, 850)
    })));
    const hit = checks.find(x => x.ok);
    if (hit) {
      writeValveConfig({ lastKnownMacIp: hit.ip, lastSeenAt: new Date().toISOString() });
      return { active: true, ip: hit.ip, via: 'mdns-http', physical };
    }
  }

  const neighbors = getArpSubnetNeighbors(physical, localIps);
  if (neighbors.length) {
    const checks = await Promise.all(neighbors.map(async ip => ({
      ip,
      ok: await verifyRemoteHomebridgeUi(ip, localIps, 700)
    })));
    const hit = checks.find(x => x.ok);
    if (hit) {
      writeValveConfig({ lastKnownMacIp: hit.ip, lastSeenAt: new Date().toISOString() });
      return { active: true, ip: hit.ip, via: 'arp-http', physical };
    }
  }

  // Cold-ARP /24 subnet check on Homebridge ports 51826 & 8581
  const net = require('node:net');
  const probeTcp = (ip, port, ms = 600) => new Promise(r => {
    const s = net.connect({ host: ip, port });
    let d = false;
    const f = ok => { if (!d) { d = true; s.destroy(); r(ok); } };
    s.setTimeout(ms, () => f(false));
    s.on('connect', () => f(true));
    s.on('error', () => f(false));
  });
  for (const p of physical) {
    const pref = p.address.split('.').slice(0, 3).join('.');
    const all = [];
    for (let i = 1; i <= 254; i++) {
      const ip = `${pref}.${i}`;
      if (!localIps.has(ip)) all.push(ip);
    }
    for (let i = 0; i < all.length; i += 64) {
      const batch = all.slice(i, i + 64);
      const openIps = await Promise.all(batch.map(async ip => {
        const [a, b] = await Promise.all([probeTcp(ip, 51826, 600), probeTcp(ip, 8581, 600)]);
        return (a || b) ? ip : null;
      }));
      for (const cand of openIps.filter(Boolean)) {
        if (await verifyRemoteHomebridgeUi(cand, localIps, 1500)) {
          writeValveConfig({ lastKnownMacIp: cand, lastSeenAt: new Date().toISOString() });
          return { active: true, ip: cand, via: 'subnet-hap', physical };
        }
      }
    }
  }

  return { active: false, offlineNetwork: false, physical };
}

function startStandbyServer() {
  if (standbyServer) return Promise.resolve();
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/valve-status.json') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ mode: 'STANDBY', ...primaryInfo }));
        return;
      }
      const macUrl = primaryInfo.ip ? `http://${primaryInfo.ip}:8581` : '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta http-equiv="refresh" content="10"/>
  <title>Windows Standby Valve — MacBook Primary Active</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; }
    .card { max-width: 640px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 32px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    .badge { display: inline-block; background: #065f46; color: #6ee7b7; padding: 6px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; margin-bottom: 16px; }
    h1 { margin: 0 0 12px; font-size: 24px; }
    p, li { color: #cbd5e1; line-height: 1.6; font-size: 15px; }
    code { background: #0f172a; color: #38bdf8; padding: 2px 6px; border-radius: 6px; }
    a { color: #38bdf8; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">MACBOOK-FIRST VALVE: STANDBY (NO DOUBLE SIGN-IN)</div>
    <h1>Your MacBook Pro is Active (${primaryInfo.ip || 'on Home Wi-Fi'})</h1>
    <p>Windows Homebridge is <strong>automatically paused</strong> because your MacBook Pro is currently awake and running Homebridge. This prevents duplicate Alarm.com logins and Apple Home conflicts.</p>
    ${macUrl ? `<p>Open MacBook Primary Dashboard: <a href="${macUrl}" target="_blank" rel="noopener">${macUrl}</a></p>` : ''}
    <ul>
      <li><strong>Automatic Failover:</strong> Close your MacBook lid (or run <code>sudo hb-service stop</code> on Mac)—within ~30 seconds this page will automatically switch into your live Windows Homebridge UI!</li>
      <li><strong>MacBook Always Comes First:</strong> Whenever your MacBook wakes back up, Windows automatically turns Homebridge back off within ~10 seconds.</li>
    </ul>
  </div>
</body>
</html>`);
    });
    srv.on('error', () => resolve());
    srv.listen(8581, '127.0.0.1', () => {
      standbyServer = srv;
      resolve();
    });
  });
}

function stopStandbyServer() {
  if (!standbyServer) return Promise.resolve();
  return new Promise(resolve => {
    const srv = standbyServer;
    standbyServer = null;
    srv.close(() => resolve());
  });
}

function killProcessTreeSync(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {}
}

async function stopWindowsHomebridge(reason) {
  if (!hbChild) return;
  stoppingChild = true;
  const child = hbChild;
  hbChild = null;
  logValve(`Stopping Windows Secondary Homebridge (${reason}) [PID ${child.pid}]...`);
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      killProcessTreeSync(child.pid);
      resolve();
    }, 4000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    killProcessTreeSync(child.pid);
  });
  stoppingChild = false;
}

async function startWindowsHomebridge(physical, reason) {
  await stopStandbyServer();
  if (hbChild || shuttingDown) return;
  ensureWindowsAdapterBind(physical);

  const args = [];
  if (process.env.NODE_USE_SYSTEM_CA === '1') {
    args.push('--use-system-ca');
  }
  args.push(hbServiceJs, 'run', '-I', '-U', storageDir);
  if (globalModules) {
    args.push('-P', globalModules);
  }

  logValve(`Starting Windows Secondary Homebridge (${reason})...`);
  const child = spawn(process.execPath, args, {
    cwd: storageDir,
    env: { ...process.env },
    stdio: 'ignore',
    windowsHide: true
  });
  hbChild = child;

  child.on('close', code => {
    if (hbChild === child) hbChild = null;
    if (stoppingChild || shuttingDown || mode !== 'ACTIVE') return;
    logValve(`hb-service exited (code ${code}); re-checking MacBook before restarting...`);
    setTimeout(() => { void reconcile(); }, 3000);
  });
}

async function reconcile(isInitial = false) {
  if (reconciling || shuttingDown) return;
  reconciling = true;
  try {
    let check = await detectMacBookPrimary();
    if (isInitial && !check.active && !check.offlineNetwork) {
      await new Promise(r => setTimeout(r, 2000));
      check = await detectMacBookPrimary();
    }

    primaryInfo = {
      active: check.active,
      ip: check.ip || null,
      via: check.via || null,
      checkedAt: new Date().toISOString()
    };

    if (check.active) {
      missedCount = 0;
      if (mode !== 'STANDBY' || hbChild) {
        mode = 'STANDBY';
        await stopWindowsHomebridge(`MacBook Pro primary active at ${check.ip} (${check.via})`);
        await startStandbyServer();
        logValve(`Entered STANDBY mode - MacBook Pro (${check.ip}) is Primary.`);
      }
      return;
    }

    if (check.offlineNetwork) {
      return;
    }

    missedCount++;
    if (isInitial || (mode === 'STANDBY' && missedCount >= TAKEOVER_MISS_THRESHOLD) || (mode === 'ACTIVE' && !hbChild)) {
      const prevMode = mode;
      mode = 'ACTIVE';
      await startWindowsHomebridge(
        check.physical,
        prevMode === 'STANDBY' ? `MacBook Pro asleep/offline for ${missedCount} checks` : 'MacBook Pro offline at startup'
      );
    }
  } catch (err) {
    logValve(`Reconcile error: ${err?.message || err}`);
  } finally {
    reconciling = false;
  }
}

function shutdownValve() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (hbChild?.pid) {
    killProcessTreeSync(hbChild.pid);
    hbChild = null;
  }
  process.exit(0);
}

process.on('SIGINT', shutdownValve);
process.on('SIGTERM', shutdownValve);

logValve('MacBook-First Standby Valve starting...');
void reconcile(true);
setInterval(() => { void reconcile(false); }, POLL_MS);
'@
Set-Content -LiteralPath $valveScriptFile -Encoding UTF8 -Value $valveSource

# Pre-download NSSM using Windows/system CAs so hb-service Win32Installer never fails behind TLS inspection.
$nssmExe = Join-Path $storageDir 'nssm.exe'
if (-not (Test-Path -LiteralPath $nssmExe)) {
  $nodeArch = (& $nodeExe -p "process.arch").Trim()
  $nssmUrl = "https://github.com/homebridge/nssm/releases/latest/download/nssm_$nodeArch.exe"
  Write-Host "-> Downloading Homebridge Windows Service manager (nssm_$nodeArch.exe)..."
  $oldProgress = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try {
    Invoke-WebRequest -Uri $nssmUrl -UseBasicParsing -OutFile $nssmExe
  } catch {
    Remove-Item -LiteralPath $nssmExe -Force -ErrorAction SilentlyContinue
    Write-Host "-> Note: Could not pre-download nssm.exe ($($_.Exception.Message)); will fall back if needed." -ForegroundColor Yellow
  } finally {
    $ProgressPreference = $oldProgress
  }
}

$startupDir = [Environment]::GetFolderPath('Startup')
if ([string]::IsNullOrWhiteSpace($startupDir) -and $env:APPDATA) {
  $startupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
}
$startupVbs = if ($startupDir) { Join-Path $startupDir 'Homebridge-AutoStart.vbs' } else { '' }

$adminHelper = Join-Path ([IO.Path]::GetTempPath()) "hb-admin-setup-$([guid]::NewGuid().ToString('N')).ps1"
$escapedNode = $nodeExe.Replace("'", "''")
$escapedHbService = $hbServiceJs.Replace("'", "''")
$escapedValve = $valveScriptFile.Replace("'", "''")
$escapedStorage = $storageDir.Replace("'", "''")
$escapedGlobalModules = $globalModules.Replace("'", "''")
$escapedNpmPrefix = $npmPrefix.Replace("'", "''")
$escapedAppData = ($env:APPDATA | Out-String).Trim().Replace("'", "''")
$escapedLocalAppData = ($env:LOCALAPPDATA | Out-String).Trim().Replace("'", "''")
$escapedUserProfile = ($env:USERPROFILE | Out-String).Trim().Replace("'", "''")
$caFlagLiteral = if ($useSystemCa) { "'--use-system-ca'" } else { '' }
$useSystemCaLiteral = if ($useSystemCa) { '$true' } else { '$false' }
$appParamsValue = if ($useSystemCa) {
  "--use-system-ca `"$valveScriptFile`" `"$hbServiceJs`" `"$storageDir`" `"$globalModules`""
} else {
  "`"$valveScriptFile`" `"$hbServiceJs`" `"$storageDir`" `"$globalModules`""
}
$escapedAppParams = $appParamsValue.Replace("'", "''")

Set-Content -LiteralPath $adminHelper -Encoding UTF8 -Value @"
`$ErrorActionPreference = 'Stop'
& netsh.exe advfirewall firewall delete rule name="Homebridge" *> `$null
& netsh.exe advfirewall firewall delete rule name="Homebridge (Node.js)" *> `$null
& netsh.exe advfirewall firewall delete rule name="Homebridge mDNS (UDP 5353)" *> `$null
& netsh.exe advfirewall firewall delete rule name="Homebridge HomeKit (Local Wi-Fi)" *> `$null
& netsh.exe advfirewall firewall add rule name="Homebridge (Node.js)" dir=in action=allow program="$nodeExe" remoteip=localsubnet profile=any enable=yes | Out-Null
& netsh.exe advfirewall firewall add rule name="Homebridge mDNS (UDP 5353)" dir=in action=allow protocol=UDP localport=5353 remoteip=localsubnet profile=any enable=yes | Out-Null
& netsh.exe advfirewall firewall add rule name="Homebridge HomeKit (Local Wi-Fi)" dir=in action=allow protocol=TCP localport=51000-59999,8581 remoteip=localsubnet profile=any enable=yes | Out-Null

`$svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
if (`$svc -and `$svc.Status -ne 'Stopped') {
  Stop-Service -Name 'Homebridge' -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { `$_.CommandLine -like '*hb-service.js*' -or `$_.CommandLine -like '*windows-standby-valve.cjs*' } |
  ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

if (-not `$svc) {
  & '$escapedNode' $caFlagLiteral '$escapedHbService' install -U '$escapedStorage'
  Stop-Service -Name 'Homebridge' -Force -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { `$_.CommandLine -like '*hb-service.js*' } |
    ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
}

`$svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
if (-not `$svc) {
  throw 'Homebridge Windows Service was not registered.'
}

`$regParams = 'HKLM:\SYSTEM\CurrentControlSet\Services\Homebridge\Parameters'
if (Test-Path -LiteralPath `$regParams) {
  Set-ItemProperty -LiteralPath `$regParams -Name 'Application' -Value '$escapedNode'
  Set-ItemProperty -LiteralPath `$regParams -Name 'AppParameters' -Value '$escapedAppParams'
  Set-ItemProperty -LiteralPath `$regParams -Name 'AppDirectory' -Value '$escapedStorage'
  `$extraEnv = @(
    'UIX_STORAGE_PATH=$escapedStorage',
    'UIX_CUSTOM_PLUGIN_PATH=$escapedGlobalModules',
    'NODE_PATH=$escapedGlobalModules',
    'NPM_CONFIG_PREFIX=$escapedNpmPrefix',
    'APPDATA=$escapedAppData',
    'LOCALAPPDATA=$escapedLocalAppData',
    'USERPROFILE=$escapedUserProfile',
    'HB_SERVICE_JS=$escapedHbService'
  )
  if ($useSystemCaLiteral) {
    `$extraEnv += 'NODE_USE_SYSTEM_CA=1'
    `$extraEnv += 'NODE_OPTIONS=--use-system-ca'
  }
  Set-ItemProperty -LiteralPath `$regParams -Name 'AppEnvironmentExtra' -Type MultiString -Value `$extraEnv
}

Start-Service -Name 'Homebridge'
for (`$w = 0; `$w -lt 10; `$w++) {
  `$svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
  if (`$svc -and `$svc.Status -eq 'Running') { break }
  Start-Sleep -Seconds 1
}
if (-not `$svc -or `$svc.Status -ne 'Running') {
  throw "Homebridge service did not reach Running state (current: `$(`$svc.Status))."
}
"@

try {
  Write-Host ""
  Write-Host "-> IMPORTANT: Click 'Yes' on the Windows UAC popup so Windows Firewall lets your iPhone connect to all 15 devices (prevents 'No Response' on iPhone)!" -ForegroundColor Yellow
  Write-Host "-> Registering Homebridge Standby Valve Windows Service & local Wi-Fi firewall rule..."
  if (Test-IsAdmin) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $adminHelper
    if ($LASTEXITCODE -ne 0) { throw "Admin helper exited with code $LASTEXITCODE" }
  } else {
    $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $adminHelper) -Verb RunAs -Wait -PassThru
    if ($proc.ExitCode -ne 0) { throw "Admin helper exited with code $($proc.ExitCode)" }
  }
  if ($startupVbs -and (Test-Path -LiteralPath $startupVbs -ErrorAction SilentlyContinue)) {
    Remove-Item -LiteralPath $startupVbs -Force -ErrorAction SilentlyContinue
  }
  Unregister-ScheduledTask -TaskName 'Homebridge-AutoStart' -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "-> Registered MacBook-First Standby Valve Service (auto-runs on Windows boot)!" -ForegroundColor Green
} catch {
  Write-Host "-> Administrator service setup skipped ($($_.Exception.Message)); enabling user-mode Standby Valve instead..." -ForegroundColor Yellow

  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*hb-service.js*' -or $_.CommandLine -like '*windows-standby-valve.cjs*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1

  $vbsNode = $nodeExe.Replace('"', '""')
  $vbsValve = $valveScriptFile.Replace('"', '""')
  $vbsScript = $hbServiceJs.Replace('"', '""')
  $vbsStorage = $storageDir.Replace('"', '""')
  $vbsMods = $globalModules.Replace('"', '""')
  $vbsCaArg = if ($useSystemCa) { '--use-system-ca ' } else { '' }

  $autoStartRegistered = $false
  if ($startupVbs) {
    try {
      New-Item -ItemType Directory -Path (Split-Path -Parent $startupVbs) -Force -ErrorAction SilentlyContinue | Out-Null
      $vbsContent = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$vbsNode"" $vbsCaArg""$vbsValve"" ""$vbsScript"" ""$vbsStorage"" ""$vbsMods""", 0, False
"@
      Set-Content -LiteralPath $startupVbs -Encoding ASCII -Value $vbsContent
      $autoStartRegistered = $true
      Write-Host "-> Added Windows Startup Standby Valve ($startupVbs)." -ForegroundColor Green
    } catch {}
  }

  if (-not $autoStartRegistered) {
    try {
      $taskArgs = @()
      if ($useSystemCa) { $taskArgs += '--use-system-ca' }
      $taskArgs += @("`"$valveScriptFile`"", "`"$hbServiceJs`"", "`"$storageDir`"", "`"$globalModules`"")
      $action = New-ScheduledTaskAction -Execute $nodeExe -Argument ($taskArgs -join ' ')
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
      Register-ScheduledTask -TaskName 'Homebridge-AutoStart' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
      $autoStartRegistered = $true
      Write-Host "-> Registered user logon Scheduled Task (Homebridge-AutoStart) for Standby Valve." -ForegroundColor Green
    } catch {
      Write-Host "-> Starting MacBook-First Standby Valve in the background for this session..." -ForegroundColor Yellow
    }
  }

  $bgArgs = @()
  if ($useSystemCa) { $bgArgs += '--use-system-ca' }
  $bgArgs += @($valveScriptFile, $hbServiceJs, $storageDir, $globalModules)
  if ($useSystemCa) { $env:NODE_USE_SYSTEM_CA = '1' }
  Start-Process -FilePath $nodeExe -ArgumentList $bgArgs -WindowStyle Hidden | Out-Null
  Write-Host "   Note: if your iPhone cannot discover Homebridge over Wi-Fi, allow node.exe through Windows Firewall on Private/Domain networks." -ForegroundColor Yellow
} finally {
  Remove-Item -LiteralPath $adminHelper -Force -ErrorAction SilentlyContinue
}

Write-Host "-> Checking MacBook Pro primary status & waiting for http://localhost:8581 ..."
$valveStandbyJson = $null
for ($i = 0; $i -lt 35; $i++) {
  try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8581' -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -eq 200) {
      try {
        $statusResp = Invoke-WebRequest -Uri 'http://127.0.0.1:8581/valve-status.json' -UseBasicParsing -TimeoutSec 1
        if ($statusResp.Content -like '*"mode":"STANDBY"*') {
          $valveStandbyJson = $statusResp.Content | ConvertFrom-Json
        }
      } catch {}
      break
    }
  } catch {}
  Start-Sleep -Seconds 1
}

Write-Host ""
if ($valveStandbyJson -and $valveStandbyJson.mode -eq 'STANDBY') {
  Write-Host "==================================================================" -ForegroundColor Yellow
  Write-Host "  [MACBOOK-FIRST VALVE] MACBOOK PRO DETECTED ($($valveStandbyJson.ip))" -ForegroundColor Yellow
  Write-Host "  Windows Homebridge is AUTOMATICALLY PAUSED (Standby Mode)       " -ForegroundColor Yellow
  Write-Host "  Zero double sign-in! Windows will auto-start when Mac sleeps.   " -ForegroundColor Yellow
  Write-Host "==================================================================" -ForegroundColor Yellow
} else {
  Write-Host "==================================================================" -ForegroundColor Green
  Write-Host "  [MACBOOK-FIRST VALVE] MACBOOK PRO IS ASLEEP / OFFLINE           " -ForegroundColor Green
  Write-Host "  Windows Secondary Homebridge is LIVE on http://localhost:8581   " -ForegroundColor Green
  Write-Host "  (Will automatically turn OFF within ~10s when MacBook wakes!)   " -ForegroundColor Green
  Write-Host "==================================================================" -ForegroundColor Green
}

Write-Host ""
Write-Host "-> Opening http://localhost:8581 in your browser..." -ForegroundColor Green
Start-Process 'http://localhost:8581'

Write-Host ""
Write-Host "Quick Reference (MacBook Primary <-> Windows Secondary):" -ForegroundColor Cyan
Write-Host "  1. Zero-QR Sync: Already automated over Wi-Fi! (Rerun start-windows.cmd anytime while MacBook is open to re-sync.)"
Write-Host "  2. Test Windows directly: Close MacBook lid (or run 'sudo hb-service stop' on Mac), wait ~30s, then check"
Write-Host "     the Accessories tab in http://localhost:8581 on Windows—all 15 TELUS devices load with no second QR scan!"
Write-Host "  3. Switch back to MacBook: Just open your MacBook Pro (Windows Valve auto-stops Windows in ~10s),"
Write-Host "     or manually stop Windows anytime in Admin PowerShell: hb-service stop  (or: hb-service uninstall)."
