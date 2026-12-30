param(
  [switch]$ResyncFromMac,
  [string]$BackupPath = ''
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host "  TELUS Security -> Apple Home (Windows Secondary Standby Setup)  " -ForegroundColor Cyan
Write-Host "  MACBOOK PRO = PRIMARY  |  WINDOWS PC = AUTOMATIC STANDBY VALVE  " -ForegroundColor Cyan
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "How Local Backup Restore & MacBook-First Standby Valve Work:" -ForegroundColor Yellow
Write-Host "  1. Optional trusted local Homebridge backup restore:"
Write-Host "     Export your own Homebridge backup locally and transfer it securely to Windows."
Write-Host "     Use -ResyncFromMac -BackupPath <local archive>; no remote login or network backup download."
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

function Invoke-NodeCjs {
  param([Parameter(Mandatory = $true)][string]$Source)
  $tmpCjs = Join-Path ([IO.Path]::GetTempPath()) ("hb-inline-" + [guid]::NewGuid().ToString('N') + '.cjs')
  try {
    [IO.File]::WriteAllText($tmpCjs, $Source, (New-Object System.Text.UTF8Encoding($false)))
    $out = & $nodeExe $tmpCjs
    if ($LASTEXITCODE -ne 0) {
      throw "Inline Node script failed with exit code $LASTEXITCODE"
    }
    return ($out -join "`n")
  } finally {
    Remove-Item -LiteralPath $tmpCjs -Force -ErrorAction SilentlyContinue
  }
}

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

$ffExePath = Join-Path $globalModules 'ffmpeg-for-homebridge\ffmpeg.exe'
$weriftDir = Join-Path $globalModules 'werift'
if (-not (Test-Path -LiteralPath $weriftDir) -or -not (Test-Path -LiteralPath $ffExePath)) {
  Write-Host "-> Installing native TELUS Camera WebRTC & FFmpeg live streaming libraries (zero Docker/NAS)..."
  & $nodeExe $npmCli install -g '--allow-scripts=ffmpeg-for-homebridge' ffmpeg-for-homebridge werift
  if ($LASTEXITCODE -ne 0) { throw "Failed to install ffmpeg-for-homebridge and werift." }
  $ffInstallJs = Join-Path $globalModules 'ffmpeg-for-homebridge\install.js'
  $ffPkgJson = Join-Path $globalModules 'ffmpeg-for-homebridge\package.json'
  if ((Test-Path -LiteralPath $ffInstallJs) -and -not (Test-Path -LiteralPath $ffExePath)) {
    $env:npm_package_version = [string]((Get-Content -LiteralPath $ffPkgJson -Raw | ConvertFrom-Json).version)
    try {
      if ($useSystemCa) { & $nodeExe --use-system-ca $ffInstallJs } else { & $nodeExe $ffInstallJs }
    } finally {
      Remove-Item Env:\npm_package_version -ErrorAction SilentlyContinue
    }
  }
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-qolsys'))) {
  Write-Host "-> Installing Qolsys local Homebridge plugin..."
  & $nodeExe $npmCli install -g --ignore-scripts homebridge-qolsys
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-qolsys." }
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-bravia-enhanced'))) {
  Write-Host "-> Installing Sony Bravia TV Homebridge plugin (isolated Child Bridge)..."
  & $nodeExe $npmCli install -g homebridge-bravia-enhanced@latest
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-bravia-enhanced." }
}

$dysonPkgJson = Join-Path $globalModules 'homebridge-dyson-pure-cool\package.json'
$needDyson = $true
if (Test-Path -LiteralPath $dysonPkgJson) {
  try {
    $dVer = [string]((Get-Content -LiteralPath $dysonPkgJson -Raw | ConvertFrom-Json).version)
    if ($dVer -and $dVer -ne '2.8.2') { $needDyson = $false }
  } catch {}
}
if ($needDyson) {
  Write-Host "-> Installing Dyson Smart Home Homebridge v2 plugin (isolated Child Bridge)..."
  & $nodeExe $npmCli install -g homebridge-dyson-pure-cool@latest
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-dyson-pure-cool." }
}

$repoRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($repoRoot)) {
  $repoRoot = (Get-Location).Path
}

# Install bundled Whirlpool Smart Laundry plugin (Washers & Dryers) into global Homebridge modules.
$whirlpoolSrc = Join-Path $repoRoot 'plugins\homebridge-whirlpool-laundry'
$whirlpoolDest = Join-Path $globalModules 'homebridge-whirlpool-laundry'
if (Test-Path -LiteralPath $whirlpoolSrc) {
  Write-Host "-> Installing Whirlpool Smart Laundry Homebridge plugin (isolated Child Bridge)..."
  if (Test-Path -LiteralPath $whirlpoolDest) {
    Remove-Item -LiteralPath $whirlpoolDest -Recurse -Force -ErrorAction SilentlyContinue
  }
  Copy-Item -LiteralPath $whirlpoolSrc -Destination $whirlpoolDest -Recurse -Force
}

# Install bundled Peloton Smart Bike plugin into global Homebridge modules.
$pelotonSrc = Join-Path $repoRoot 'plugins\homebridge-peloton-bike'
$pelotonDest = Join-Path $globalModules 'homebridge-peloton-bike'
if (Test-Path -LiteralPath $pelotonSrc) {
  Write-Host "-> Installing Peloton Smart Bike Homebridge plugin (isolated Child Bridge)..."
  if (Test-Path -LiteralPath $pelotonDest) {
    Remove-Item -LiteralPath $pelotonDest -Recurse -Force -ErrorAction SilentlyContinue
  }
  Copy-Item -LiteralPath $pelotonSrc -Destination $pelotonDest -Recurse -Force
}

# Install bundled MacBook Pro & Windows PC plugin into global Homebridge modules.
$computerSrc = Join-Path $repoRoot 'plugins\homebridge-computer-control'
$computerDest = Join-Path $globalModules 'homebridge-computer-control'
if (Test-Path -LiteralPath $computerSrc) {
  Write-Host "-> Installing MacBook Pro & Windows PC Homebridge plugin (isolated Child Bridge)..."
  if (Test-Path -LiteralPath $computerDest) {
    Remove-Item -LiteralPath $computerDest -Recurse -Force -ErrorAction SilentlyContinue
  }
  Copy-Item -LiteralPath $computerSrc -Destination $computerDest -Recurse -Force
}

# Upgrade Dyson pairing UI (http://localhost:48000/pair) to match Sony Bravia's guided pairing UI & lock to 127.0.0.1.
$dysonPairUiSrc = Join-Path $repoRoot 'plugins\dyson-pair-ui\credentials-generator-website.js'
$dysonPairUiDest = Join-Path $globalModules 'homebridge-dyson-pure-cool\src\credentials-generator-website.js'
if ((Test-Path -LiteralPath $dysonPairUiSrc) -and (Test-Path -LiteralPath (Split-Path -Parent $dysonPairUiDest))) {
  Write-Host "-> Upgrading Dyson pairing UI (http://localhost:48000/pair) to match Sony TV pairing & locking to localhost..."
  Copy-Item -LiteralPath $dysonPairUiSrc -Destination $dysonPairUiDest -Force
}

# Lock Sony Bravia pairing & channel web UI (ports 8999/8998) strictly to 127.0.0.1 & install Sony TV Functions IRCC buttons.
$braviaIndexJs = Join-Path $globalModules 'homebridge-bravia-enhanced\index.js'
if (Test-Path -LiteralPath $braviaIndexJs) {
  $env:HB_BRAVIA_SEC_INDEX = $braviaIndexJs
  $patchBraviaLocalhostScript = @'
const fs = require('node:fs');
const fp = process.env.HB_BRAVIA_SEC_INDEX;
const MARKER_BTN = '// TELUS-SONY-BUTTONS-PATCH-V1';
const MARKER = '// TELUS-BRAVIA-LOCALHOST-PATCH-V1';
let src = fs.readFileSync(fp, 'utf8').replace(/\r\n/g, '\n');
let changed = false;
if (!src.includes(MARKER_BTN) && src.includes('const VIRTUAL_INPUTS = [')) {
  src = src.replace(
    "const VIRTUAL_INPUTS = [\n  { name: 'Teletext', uri: 'ircc:Teletext' },",
    "const VIRTUAL_INPUTS = [\n  { name: 'Nav Up', uri: 'ircc:Up', alwaysButton: true },\n  { name: 'Nav Down', uri: 'ircc:Down', alwaysButton: true },\n  { name: 'Nav Left', uri: 'ircc:Left', alwaysButton: true },\n  { name: 'Nav Right', uri: 'ircc:Right', alwaysButton: true },\n  { name: 'Select OK', uri: 'ircc:Confirm', alwaysButton: true },\n  { name: 'Back', uri: 'ircc:Return', alwaysButton: true },\n  { name: 'Exit', uri: 'ircc:Exit', alwaysButton: true },\n  { name: 'Volume Up', uri: 'ircc:VolumeUp', alwaysButton: true },\n  { name: 'Volume Down', uri: 'ircc:VolumeDown', alwaysButton: true },\n  { name: 'Mute Toggle', uri: 'ircc:Mute', alwaysButton: true },\n  { name: 'Play', uri: 'ircc:Play', alwaysButton: true },\n  { name: 'Pause', uri: 'ircc:Pause', alwaysButton: true },\n  { name: 'Stop', uri: 'ircc:Stop', alwaysButton: true },\n  { name: 'Rewind', uri: 'ircc:Rewind', alwaysButton: true },\n  { name: 'Fast Forward', uri: 'ircc:Forward', alwaysButton: true },\n  { name: 'Previous Track', uri: 'ircc:Prev', alwaysButton: true },\n  { name: 'Next Track', uri: 'ircc:Next', alwaysButton: true },\n  { name: 'Teletext', uri: 'ircc:Teletext' },"
  );
  src = src.replace(
    "const IRCC_FALLBACK = {\n  Teletext: 'AAAAAQAAAAEAAAA/Aw==',",
    "const IRCC_FALLBACK = {\n  Up: 'AAAAAQAAAAEAAAB0Aw==',\n  Down: 'AAAAAQAAAAEAAAB1Aw==',\n  Left: 'AAAAAQAAAAEAAAA0Aw==',\n  Right: 'AAAAAQAAAAEAAAAzAw==',\n  Confirm: 'AAAAAQAAAAEAAABlAw==',\n  Return: 'AAAAAgAAAJcAAAAjAw==',\n  Exit: 'AAAAAQAAAAEAAABjAw==',\n  VolumeUp: 'AAAAAQAAAAEAAAASAw==',\n  VolumeDown: 'AAAAAQAAAAEAAAATAw==',\n  Mute: 'AAAAAQAAAAEAAAAUAw==',\n  Play: 'AAAAAgAAAJcAAAAaAw==',\n  Pause: 'AAAAAgAAAJcAAAAZAw==',\n  Stop: 'AAAAAgAAAJcAAAAYAw==',\n  Rewind: 'AAAAAgAAAJcAAAAbAw==',\n  Forward: 'AAAAAgAAAJcAAAAcAw==',\n  Prev: 'AAAAAgAAAJcAAAA8Aw==',\n  Next: 'AAAAAgAAAJcAAAA9Aw==',\n  Teletext: 'AAAAAQAAAAEAAAA/Aw==',"
  );
  src = src.replace(
    "  _initSideAccessories() {\n    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;\n    const full = this._readFullScanCache();\n    const selUris = this.getSelectedChannelUris();\n    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;\n    this._refreshSideAccessories(full, picked);\n  }",
    "  _initSideAccessories() {\n    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;\n    const full = this._readFullScanCache();\n    if (this.functionsAccessory && !full.some((c) => Array.isArray(c) && String(c[1] || '').indexOf('ircc:') === 0)) {\n      VIRTUAL_INPUTS.forEach((v) => {\n        if (!v.needs) full.push([v.name, v.uri, Characteristic.InputSourceType.OTHER]);\n      });\n    }\n    const selUris = this.getSelectedChannelUris();\n    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;\n    this._refreshSideAccessories(full, picked);\n  }"
  );
  src = src.replace('if (keys && !keys[key]) return;', 'if (keys && !keys[key] && !v.alwaysButton) return;');
  src = src.replace('if (this.power) this.sendRemoteFunction(key);', 'this.sendRemoteFunction(key);');
  src = MARKER_BTN + '\n' + src;
  changed = true;
}
if (!src.includes(MARKER) && src.includes('this.webServer = http.createServer')) {
  src = src.replace(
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
  src = src.replace(
    "this.webServer.listen(this.channelSelectorPort, '0.0.0.0', () => {",
    "this.webServer.listen(this.channelSelectorPort, '127.0.0.1', () => {"
  );
  src = MARKER + '\n' + src;
  changed = true;
}
if (changed) fs.writeFileSync(fp, src, 'utf8');
'@
  try {
    Invoke-NodeCjs $patchBraviaLocalhostScript | Out-Null
  } finally {
    Remove-Item Env:\HB_BRAVIA_SEC_INDEX -ErrorAction SilentlyContinue
  }
}

$adcPkgDir = Join-Path $globalModules 'homebridge-node-alarm-dot-com'
if (Test-Path -LiteralPath (Join-Path $adcPkgDir 'dist')) {
  Write-Host "-> Applying TELUS live camera WebRTC/snapshot streaming & Celsius thermostat patch..."
  $camStreamerSrc = Join-Path $repoRoot 'plugins\telus-camera-stream\adc-camera-streamer.cjs'
  if (Test-Path -LiteralPath $camStreamerSrc) {
    Copy-Item -LiteralPath $camStreamerSrc -Destination (Join-Path $adcPkgDir 'dist\handlers\adc-camera-streamer.cjs') -Force
  }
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
        if (!hap?.CameraController || typeof accessory.configureController !== 'function') return;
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
        accessory.context = { accID: id, name, model, motionDetected: false, motionActiveUntil: 0, isDoorbell, isNotCommunicating: Boolean(camera.attributes.isNotCommunicating), cameraType: 'default' };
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
    Invoke-NodeCjs $patchAdcScript | Out-Null
  } finally {
    Remove-Item Env:\HB_ADC_PKG_DIR -ErrorAction SilentlyContinue
  }
}

foreach ($hapRel in @('homebridge\node_modules\@homebridge\hap-nodejs\dist\lib\HAPServer.js', '@homebridge\hap-nodejs\dist\lib\HAPServer.js')) {
  $hapServerJs = Join-Path $globalModules $hapRel
  if (Test-Path -LiteralPath $hapServerJs) {
    $env:HB_HAP_SERVER_JS = $hapServerJs
    $patchHapScript = @'
const fs = require('node:fs');
const fp = process.env.HB_HAP_SERVER_JS;
const MARKER = '// TELUS-HAP-LOCALHOST-INSECURE-V1';
let src = fs.readFileSync(fp, 'utf8').replace(/\r\n/g, '\n');
if (!src.includes(MARKER) && src.includes('handleAccessories(connection,')) {
  if (!src.includes("from 'node:os'") && !src.includes('from "node:os"') && !src.includes('require("os")')) {
    if (src.includes("import { EventEmitter } from 'node:events';")) {
      src = src.replace("import { EventEmitter } from 'node:events';", "import { EventEmitter } from 'node:events';\nimport os from 'node:os';");
    } else if (src.includes('"use strict";')) {
      src = src.replace('"use strict";', '"use strict";\nconst os = require("os");');
    }
  }
  src = src.replace(
    '        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));\n    }',
    '        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));\n    }\n    _allowInsecureForConnection(connection) {\n        if (!this.allowInsecureRequest) return false;\n        const ra = String(connection?.remoteAddress || "").replace(/^::ffff:/, "");\n        if (!ra) return false;\n        if (ra === "127.0.0.1" || ra === "::1") return true;\n        const la = String(connection?.localAddress || "").replace(/^::ffff:/, "");\n        if (ra === la) return true;\n        for (const list of Object.values((typeof os !== "undefined" && os.networkInterfaces ? os.networkInterfaces() : null) || {})) {\n            for (const iface of list || []) { if (iface && iface.address === ra) return true; }\n        }\n        return false;\n    }'
  );
  src = src.replace('const maxBodySize = connection.isAuthenticated() || this.allowInsecureRequest', 'const maxBodySize = connection.isAuthenticated() || this._allowInsecureForConnection(connection)');
  src = src.replace('handleIdentifyRequest(_connection, _url, _request, _data, response) {\n        // POST body is empty\n        if (this.accessoryInfo.paired() && !this.allowInsecureRequest) {', 'handleIdentifyRequest(connection, _url, _request, _data, response) {\n        // POST body is empty\n        if (this.accessoryInfo.paired() && !this._allowInsecureForConnection(connection)) {');
  src = src.replaceAll('!this.allowInsecureRequest && this.accessoryInfo.paired()', '!this._allowInsecureForConnection(connection) && this.accessoryInfo.paired()');
  src = src.replaceAll('!this.allowInsecureRequest && !connection.isAuthenticated()', '!this._allowInsecureForConnection(connection) && !connection.isAuthenticated()');
  src = src.replaceAll('!(this.allowInsecureRequest && authorizationBuffer', '!(this._allowInsecureForConnection(connection) && authorizationBuffer');
  fs.writeFileSync(fp, MARKER + '\n' + src, 'utf8');
}
'@
    try {
      Invoke-NodeCjs $patchHapScript | Out-Null
    } finally {
      Remove-Item Env:\HB_HAP_SERVER_JS -ErrorAction SilentlyContinue
    }
  }
}

$ciaoResponderJs = Join-Path $globalModules 'homebridge\node_modules\@homebridge\ciao\lib\Responder.js'
if (Test-Path -LiteralPath $ciaoResponderJs) {
  $env:HB_CIAO_RESPONDER = $ciaoResponderJs
  $patchCiaoScript = @'
const fs = require('node:fs');
const fp = process.env.HB_CIAO_RESPONDER;
let src = fs.readFileSync(fp, 'utf8');
if (!src.startsWith('// TELUS-CIAO-BROADCAST-V1')) {
  src = src.replace(
    'if (options?.periodicBroadcasts) {\n            this.broadcastInterval = setTimeout(this.handlePeriodicBroadcasts.bind(this), 30000).unref();\n        }',
    'if (options?.periodicBroadcasts !== false) {\n            this.broadcastInterval = setTimeout(this.handlePeriodicBroadcasts.bind(this), 10000).unref();\n        }'
  );
  src = src.replace(
    /if \(options\?\.periodicBroadcasts\) \{\r?\n\s*this\.broadcastInterval = setTimeout\(this\.handlePeriodicBroadcasts\.bind\(this\), 30000\)\.unref\(\);\r?\n\s*\}/,
    'if (options?.periodicBroadcasts !== false) {\n            this.broadcastInterval = setTimeout(this.handlePeriodicBroadcasts.bind(this), 10000).unref();\n        }'
  );
  fs.writeFileSync(fp, '// TELUS-CIAO-BROADCAST-V1\n' + src, 'utf8');
}
'@
  try {
    Invoke-NodeCjs $patchCiaoScript | Out-Null
  } finally {
    Remove-Item Env:\HB_CIAO_RESPONDER -ErrorAction SilentlyContinue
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
              } elseif ($pName -eq 'homebridge-dyson-pure-cool') {
                & $nodeExe $npmCli install -g 'homebridge-dyson-pure-cool@latest'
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
      res.on('end', () => {
        if (port === 51826 && res.statusCode === 470 && String(res.headers['content-type'] || '').includes('application/hap+json') && body.includes('-70401')) {
          return finish(true);
        }
        finish(res.statusCode === 200 && body.includes(matchStr));
      });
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
    return (Invoke-NodeCjs $discoverMacLanScript).Trim()
  } finally {
    Remove-Item Env:\HB_VALVE_META, Env:\HB_MAC_HINT -ErrorAction SilentlyContinue
  }
}

# Backups contain private provider credentials and Apple Home pairing material.
# Never authenticate to another Homebridge instance or fetch backups over HTTP.
$alreadySyncedAt = ''
if (Test-Path -LiteralPath $valveMetaFile) {
  try {
    $alreadySyncedAt = [string](((Get-Content -LiteralPath $valveMetaFile -Raw) -replace "^\uFEFF", '' | ConvertFrom-Json).syncedFromMacAt)
  } catch {}
}
$persistDir = Join-Path $storageDir 'persist'
$hasLocalPairing = [bool]((Test-Path -LiteralPath $persistDir) -and (Get-ChildItem -LiteralPath $persistDir -Filter 'AccessoryInfo.*.json' -File -ErrorAction SilentlyContinue))
if ($ResyncFromMac -or $BackupPath -or (-not $alreadySyncedAt -and -not $hasLocalPairing)) {
  Write-Host "-> To transfer pairings, export your own Homebridge backup locally on the primary Mac and transfer it securely. The installer will never request a remote login." -ForegroundColor Yellow
  if (-not $BackupPath) {
    $downloadsDir = Join-Path $env:USERPROFILE 'Downloads'
    if (Test-Path -LiteralPath $downloadsDir) {
      $latestBackup = Get-ChildItem -LiteralPath $downloadsDir -Filter 'homebridge-backup-*.tar.gz' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if ($latestBackup) {
        $restoreAns = Read-Host "Found backup '$($latestBackup.Name)' in Downloads. Restore only if you personally exported and securely transferred it (y/N)"
        if ($restoreAns -match '^(?i)y(?:es)?$') { $BackupPath = $latestBackup.FullName }
      }
    }
  }
  if ($BackupPath) {
    if (-not (Test-Path -LiteralPath $BackupPath -PathType Leaf) -or $BackupPath -notmatch '\.tar\.gz$') {
      throw "Specify your own trusted local Homebridge .tar.gz backup using -BackupPath."
    }
    $artifact = Get-Item -LiteralPath $BackupPath -ErrorAction Stop
    if ($artifact.FullName -notmatch '^[A-Za-z]:\\' -or ($artifact.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Copy the backup to a regular file on a local drive before restoring."
    }
    $BackupPath = $artifact.FullName
    $checksumPath = "$BackupPath.sha256"
    if (-not (Test-Path -LiteralPath $checksumPath -PathType Leaf)) {
      throw "Missing backup checksum. Prepare the archive locally with prepare-trusted-backup.command first."
    }
    $expectedDigest = (Get-Content -LiteralPath $checksumPath -Raw).Trim()
    if ($expectedDigest -notmatch '^[A-Fa-f0-9]{64}$' -or (Get-FileHash -LiteralPath $BackupPath -Algorithm SHA256).Hash -ne $expectedDigest) {
      throw "Backup checksum verification failed; no pairing state was restored."
    }
    Restore-HomebridgeBackupArchive -ArchivePath $BackupPath
    Write-Host "-> Restored your local Homebridge backup. Keep the archive private." -ForegroundColor Green
  } elseif ($ResyncFromMac) {
    throw "No trusted local backup supplied; existing pairing state was not restored. Export your own Mac backup and rerun with -ResyncFromMac -BackupPath <local archive>."
  } else {
    Write-Host "-> No backup restored; configure your own account in the local Homebridge UI."
  }
} else {
  Write-Host "-> Local Apple Home pairing is already present; preserving existing account and pairing state." -ForegroundColor Green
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
$detectedAdapter = (Invoke-NodeCjs $detectScript).Trim()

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
$hasPluginConfig = (Invoke-NodeCjs $checkCfgScript).Trim()

if ($hasPluginConfig -eq '0') {
  Write-Host "-> Set up your own TELUS / Alarm.com account only in the local Homebridge UI."
} else {
  Write-Host "-> Found existing TELUS / Qolsys config (preserving login and pairing)."
}
$env:HB_BIND_IFACE = $detectedAdapter
$env:HB_STARTUP_OPTS = $startupOptsFile
$env:HB_GLOBAL_MODULES = $globalModules
$env:HB_USE_SYSTEM_CA = if ($useSystemCa) { '1' } else { '0' }

try {
  Write-Host "-> Scanning home Wi-Fi for Sony Bravia TVs & configuring isolated Sony/Dyson/Whirlpool Child Bridges (zero touch to TELUS/Alarm.com)..."
  $updateCfgScript = @'
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const pathMod = require('node:path');

const file = process.env.HB_STORAGE_CONFIG;
const startupFile = process.env.HB_STARTUP_OPTS;
const iface = (process.env.HB_BIND_IFACE || '').trim();
const hex = () => crypto.randomInt(0, 256).toString(16).toUpperCase().padStart(2, '0');
const makeMac = () => ['0E', hex(), hex(), hex(), hex(), hex()].join(':');
const makePin = () => {
  const raw = String(crypto.randomInt(10000000, 100000000));
  return raw.slice(0, 3) + '-' + raw.slice(3, 5) + '-' + raw.slice(5);
};

function getPrimaryLanIp() {
  const skipPrefix = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
  const skipSub = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;
  for (const [raw, addrs] of Object.entries(os.networkInterfaces() || {})) {
    const name = raw.trim();
    if (!name || skipPrefix.test(name) || skipSub.test(name)) continue;
    const v4 = (addrs || []).find(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.'));
    if (v4 && v4.address !== '192.168.56.1') return v4.address;
  }
  return '';
}

function browseCastNames(localIp) {
  return new Promise(resolve => {
    const names = new Map();
    if (!localIp) return resolve(names);
    const h = Buffer.alloc(12);
    h.writeUInt16BE(0x2244, 0);
    h.writeUInt16BE(1, 4);
    const parts = [h];
    for (const lbl of ['_googlecast', '_tcp', 'local']) {
      const b = Buffer.from(lbl, 'ascii');
      parts.push(Buffer.from([b.length]), b);
    }
    parts.push(Buffer.from([0]));
    const t = Buffer.alloc(4);
    t.writeUInt16BE(12, 0);
    t.writeUInt16BE(0x8001, 2);
    parts.push(t);
    const pkt = Buffer.concat(parts);

    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => {});
    sock.on('message', (msg, rinfo) => {
      const txt = msg.toString('latin1');
      const m = txt.match(/fn=([^\x00-\x1f]+)/);
      if (m && m[1] && rinfo?.address) names.set(rinfo.address, m[1].trim());
    });
    sock.bind(0, localIp, () => {
      try { sock.send(pkt, 5353, '224.0.0.251'); } catch {}
    });
    setTimeout(() => { try { sock.close(); } catch {} resolve(names); }, 1200);
  });
}

function probeSony(ip) {
  return new Promise(resolve => {
    const body = JSON.stringify({ id: 1, method: 'getInterfaceInformation', version: '1.0', params: [] });
    let done = false;
    const finish = val => { if (!done) { done = true; resolve(val); } };
    const req = http.request({
      host: ip,
      port: 80,
      path: '/sony/system',
      method: 'POST',
      timeout: 1000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      if (res.statusCode !== 200) { res.resume(); return finish(null); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (data.length < 4096) data += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          const r = j?.result?.[0];
          if (r && r.productCategory === 'tv') return finish({ ip, modelName: r.modelName || 'Sony Bravia TV' });
        } catch {}
        finish(null);
      });
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.write(body);
    req.end();
  });
}

function lookupMac(ip) {
  try {
    const out = execFileSync('arp.exe', ['-a', ip], { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})/);
    if (m) return m[1].toUpperCase().replace(/-/g, ':');
  } catch {}
  return '';
}

(async () => {
  const localIp = getPrimaryLanIp();
  const castNames = await browseCastNames(localIp);
  const discovered = [];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(localIp)) {
    const prefix = localIp.split('.').slice(0, 3).join('.');
    const ips = [];
    for (let i = 2; i <= 254; i++) {
      const cand = prefix + '.' + i;
      if (cand !== localIp) ips.push(cand);
    }
    for (let i = 0; i < ips.length; i += 45) {
      const found = await Promise.all(ips.slice(i, i + 45).map(probeSony));
      for (const item of found) {
        if (item) {
          item.name = castNames.get(item.ip) || item.modelName || 'Sony Bravia TV';
          item.mac = lookupMac(item.ip);
          discovered.push(item);
        }
      }
    }
  }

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
  if (iface) cfg.bridge.bind = ['0.0.0.0', iface];
  cfg.accessories = Array.isArray(cfg.accessories) ? cfg.accessories : [];
  cfg.platforms = Array.isArray(cfg.platforms) ? cfg.platforms : [];
  if (!cfg.platforms.some(p => p && p.platform === 'config')) {
    cfg.platforms.push({ name: 'Config', port: 8581, platform: 'config', host: '127.0.0.1', auth: 'form' });
  }
  for (const p of cfg.platforms) {
    if (p && p.platform === 'config') {
      p.host = '127.0.0.1';
      p.auth = 'form';
    }
  }

  // Retain existing provider configuration and pairing. No credentials are read from the installer environment.
  for (const p of cfg.platforms) {
    if (p && p.platform === 'Alarmdotcom' && !p._bridge) {
      p._bridge = {
        username: makeMac(),
        port: crypto.randomInt(52001, 59000),
        name: 'TELUS Security Bridge'
      };
    }
  }

  // Merge Sony Bravia TVs in isolated Child Bridge (never touches Alarmdotcom).
  const defaultApps = [{ title: 'Netflix' }, { title: 'YouTube' }, { title: 'Prime Video' }, { title: 'Disney' }, { title: 'Apple TV' }, { title: 'Spotify' }];
  let bIdx = cfg.platforms.findIndex(p => p && p.platform === 'BraviaPlatform');
  const prevB = bIdx >= 0 ? cfg.platforms[bIdx] : null;
  const tvs = Array.isArray(prevB?.tvs) ? prevB.tvs : [];
  const usedPorts = new Set(tvs.map(t => Number(t?.serverPort)).filter(n => Number.isInteger(n) && n > 0));
  const usedNames = new Set(tvs.map(t => String(t?.name || '').toLowerCase()).filter(Boolean));
  const nextPort = () => { let p = 8999; while (usedPorts.has(p)) p--; usedPorts.add(p); return p; };
  const normMac = m => { const h = String(m || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase(); return h.length === 12 ? h.match(/.{2}/g).join(':') : ''; };

  for (const d of discovered) {
    const dMac = normMac(d.mac);
    const hit = tvs.find(t => t.ip === d.ip || (dMac && normMac(t.mac) === dMac));
    if (hit) {
      hit.ip = d.ip;
      if (dMac && !hit.mac) hit.mac = dMac;
      if (!hit.serverPort) hit.serverPort = nextPort();
      if (hit.externalaccessory === undefined) hit.externalaccessory = true;
    } else {
      let nm = String(d.name || 'Sony Bravia TV').trim() || 'Sony Bravia TV';
      let k = 2;
      const base = nm;
      while (usedNames.has(nm.toLowerCase())) nm = base + ' ' + (k++);
      usedNames.add(nm.toLowerCase());
      const entry = {
        name: nm,
        ip: d.ip,
        serverPort: nextPort(),
        externalaccessory: true,
        soundoutput: 'speaker',
        sources: ['extInput:hdmi'],
        applications: defaultApps,
        maxInputSources: 40
      };
      if (dMac) entry.mac = dMac;
      tvs.push(entry);
      console.log('   + Discovered Sony Bravia TV: "' + nm + '" (' + d.ip + ')');
    }
  }

  const braviaBlock = {
    name: prevB?.name || 'Sony Bravia TV',
    platform: 'BraviaPlatform',
    ...(prevB || {}),
    autoscan: prevB?.autoscan !== false,
    tvs,
    _bridge: prevB?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: 'Sony Bravia TV Bridge'
    }
  };
  if (bIdx >= 0) cfg.platforms[bIdx] = braviaBlock; else cfg.platforms.push(braviaBlock);

  // Merge Dyson Pure Cool in isolated Child Bridge (never touches Alarmdotcom).
  let dIdx = cfg.platforms.findIndex(p => p && p.platform === 'DysonPureCoolPlatform');
  const prevD = dIdx >= 0 ? cfg.platforms[dIdx] : null;
  const dysonBlock = {
    name: prevD?.name || 'Dyson',
    platform: 'DysonPureCoolPlatform',
    devices: Array.isArray(prevD?.devices) ? prevD.devices : [],
    updateInterval: prevD?.updateInterval || 60000,
    credentialsGeneratorPort: prevD?.credentialsGeneratorPort || 48000,
    ...(prevD || {}),
    _bridge: prevD?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: 'Dyson Smart Home Bridge'
    }
  };
  if (!Array.isArray(dysonBlock.devices)) dysonBlock.devices = [];
  if (dIdx >= 0) cfg.platforms[dIdx] = dysonBlock; else cfg.platforms.push(dysonBlock);

  // Merge Whirlpool Smart Laundry (Washer & Dryer) in isolated Child Bridge (never touches Alarmdotcom).
  let wIdx = cfg.platforms.findIndex(p => p && p.platform === 'WhirlpoolLaundryPlatform');
  const prevW = wIdx >= 0 ? cfg.platforms[wIdx] : null;
  const whirlpoolBlock = {
    name: prevW?.name || 'Whirlpool Laundry',
    platform: 'WhirlpoolLaundryPlatform',
    brand: prevW?.brand || 'whirlpool',
    region: prevW?.region || 'US',
    pairingPort: prevW?.pairingPort || 48001,
    pollInterval: prevW?.pollInterval || 60000,
    enableDoorSensor: prevW?.enableDoorSensor !== false,
    enableCycleCompleteAlert: prevW?.enableCycleCompleteAlert !== false,
    enableDrumLight: prevW?.enableDrumLight !== false,
    ...(prevW || {}),
    _bridge: prevW?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: 'Whirlpool Laundry Bridge'
    }
  };
  if (wIdx >= 0) cfg.platforms[wIdx] = whirlpoolBlock; else cfg.platforms.push(whirlpoolBlock);

  // Merge Peloton Smart Bike in isolated Child Bridge (never touches Alarmdotcom).
  let pIdx = cfg.platforms.findIndex(p => p && p.platform === 'PelotonBikePlatform');
  const prevP = pIdx >= 0 ? cfg.platforms[pIdx] : null;
  const pelotonBlock = {
    name: prevP?.name || 'Peloton Bike',
    platform: 'PelotonBikePlatform',
    pairingPort: prevP?.pairingPort || 48003,
    pollInterval: prevP?.pollInterval || 45000,
    cooldownMinutes: prevP?.cooldownMinutes ?? 2,
    cyclingOnly: Boolean(prevP?.cyclingOnly),
    enableWorkoutCompleteAlert: prevP?.enableWorkoutCompleteAlert !== false,
    ...(prevP || {}),
    _bridge: prevP?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: 'Peloton Smart Bike Bridge'
    }
  };
  if (pIdx >= 0) cfg.platforms[pIdx] = pelotonBlock; else cfg.platforms.push(pelotonBlock);

  // Merge MacBook Pro & Windows PC tiles in isolated Child Bridge (never touches Alarmdotcom).
  let cIdx = cfg.platforms.findIndex(p => p && p.platform === 'ComputerControlPlatform');
  const prevC = cIdx >= 0 ? cfg.platforms[cIdx] : null;
  const computerBlock = {
    name: prevC?.name || 'Computers',
    platform: 'ComputerControlPlatform',
    macbookName: prevC?.macbookName || 'MacBook Pro',
    windowsName: prevC?.windowsName || 'Windows PC',
    offAction: prevC?.offAction || 'lock',
    enableOccupancySensor: prevC?.enableOccupancySensor !== false,
    pollInterval: prevC?.pollInterval || 15000,
    pairingPort: prevC?.pairingPort || 48004,
    ...(prevC || {}),
    _bridge: prevC?._bridge || {
      username: makeMac(),
      port: crypto.randomInt(52001, 59000),
      name: 'Computers Bridge'
    }
  };
  if (cIdx >= 0) cfg.platforms[cIdx] = computerBlock; else cfg.platforms.push(computerBlock);

  fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + '\n', 'utf8');

  let startup = { debugMode: false, keepOrphans: false, insecureMode: true, env: {} };
  if (fs.existsSync(startupFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(startupFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        startup = { ...startup, ...parsed, insecureMode: true, env: { ...(parsed.env || {}) } };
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
})().catch(e => {
  process.stderr.write(String(e?.stack || e) + '\n');
  process.exit(1);
});
'@
  Invoke-NodeCjs $updateCfgScript | Write-Host
} finally {
  Remove-Item Env:\HB_STORAGE_CONFIG, Env:\HB_BIND_IFACE, Env:\HB_STARTUP_OPTS, Env:\HB_GLOBAL_MODULES, Env:\HB_USE_SYSTEM_CA -ErrorAction SilentlyContinue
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
const lanSyncFile = path.join(storageDir, 'lan-sync.cjs');

let LanSyncNode = null;
try {
  if (fs.existsSync(lanSyncFile)) {
    ({ LanSyncNode } = require(lanSyncFile));
  }
} catch {}

const POLL_MS = 10000;
const TAKEOVER_MISS_THRESHOLD = 3; // ~30s of confirmed MacBook sleep before Windows takes over
const SKIP_PREFIX = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const SKIP_SUB = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;

let mode = 'INIT'; // 'STANDBY' | 'ACTIVE'
let hbChild = null;
let stoppingChild = false;
let standbyServer = null;
let syncNode = null;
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
    let changed = false;
    cfg.bridge = cfg.bridge && typeof cfg.bridge === 'object' ? cfg.bridge : {};
    const curBind = Array.isArray(cfg.bridge.bind) ? cfg.bridge.bind : [];
    if (cfg.bridge.advertiser !== 'ciao' || curBind.length !== 2 || curBind[0] !== '0.0.0.0' || curBind[1] !== iface) {
      cfg.bridge.advertiser = 'ciao';
      cfg.bridge.bind = ['0.0.0.0', iface];
      changed = true;
    }
    if (Array.isArray(cfg.platforms)) {
      const uiPlat = cfg.platforms.find(p => p && p.platform === 'config');
      if (uiPlat && (uiPlat.host !== '127.0.0.1' || uiPlat.auth !== 'form')) {
        uiPlat.host = '127.0.0.1';
        uiPlat.auth = 'form';
        changed = true;
      }
    }
    if (changed) {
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
    const reqPath = port === 51826 ? '/accessories' : (port === 51825 ? '/sync/ping' : '/');
    const req = http.get({ host: ip, port, path: reqPath, timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (body.length < 8192) body += chunk;
      });
      res.on('end', () => {
        if (port === 51826 && res.statusCode === 470 && String(res.headers['content-type'] || '').includes('application/hap+json') && body.includes('-70401')) {
          return done(true);
        }
        if (port === 51825 && res.statusCode === 200 && body.includes('"role":"macbook"')) {
          return done(true);
        }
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
  const [uiOk, hapOk, syncOk] = await Promise.all([
    checkRemotePort(ip, 8581, '<title>Homebridge</title>', timeoutMs),
    checkRemotePort(ip, 51826, 'homebridge.io', timeoutMs),
    checkRemotePort(ip, 51825, 'hb-lan-sync-v1', timeoutMs)
  ]);
  return uiOk || hapOk || syncOk;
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
        const [a, b, c] = await Promise.all([probeTcp(ip, 51826, 600), probeTcp(ip, 51825, 600), probeTcp(ip, 8581, 600)]);
        return (a || b || c) ? ip : null;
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
      const macUrl = '';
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

  const mdnsHelper = path.join(storageDir, 'windows-native-mdns.ps1');
  const lanIp = physical[0]?.address;
  if (lanIp && child.pid && fs.existsSync(mdnsHelper)) {
    try {
      const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      const mdnsProc = spawn(psExe, ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', mdnsHelper, storageDir, lanIp, String(child.pid)], {
        cwd: storageDir,
        stdio: 'ignore',
        windowsHide: true
      });
      mdnsProc.unref();
    } catch {}
  }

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
      if (syncNode) {
        syncNode.syncWithPeer({ candidateIp: check.ip }).catch(() => {});
      }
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

if (LanSyncNode) {
  try {
    syncNode = new LanSyncNode({
      storageDir,
      role: 'windows',
      logger: logValve,
      onAppliedChanges: async (changedPaths) => {
        if (mode === 'ACTIVE' && hbChild && !stoppingChild && !shuttingDown) {
          const { physical } = getNetworkSnapshot();
          await stopWindowsHomebridge(`Applying incoming MacBook sync (${changedPaths.length} file(s))`);
          await startWindowsHomebridge(physical, 'Reloaded after encrypted MacBook sync');
        }
      }
    });
    syncNode.start().then(() => {
      logValve(`Encrypted LAN Sync active on port ${syncNode.syncPort} (UI: http://localhost:${syncNode.portalPort}/pair, key #${syncNode.keyFingerprint})`);
    }).catch(err => {
      logValve(`LAN Sync start warning: ${err?.message || err}`);
    });
  } catch (err) {
    logValve(`LAN Sync init warning: ${err?.message || err}`);
  }
}

logValve('MacBook-First Standby Valve starting...');
void reconcile(true);
setInterval(() => { void reconcile(false); }, POLL_MS);
'@
Set-Content -LiteralPath $valveScriptFile -Encoding UTF8 -Value $valveSource

$lanSyncRepoFile = Join-Path $repoRoot 'lan-sync.cjs'
if (Test-Path -LiteralPath $lanSyncRepoFile) {
  Copy-Item -LiteralPath $lanSyncRepoFile -Destination (Join-Path $storageDir 'lan-sync.cjs') -Force
}

$nativeMdnsFile = Join-Path $storageDir 'windows-native-mdns.ps1'
$nativeMdnsSource = @'
param(
    [Parameter(Mandatory = $true)][string]$StorageDir,
    [Parameter(Mandatory = $true)][string]$IpAddress,
    [Parameter(Mandatory = $true)][int]$WatchPid
)

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WinMdns {
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    public delegate void DnsServiceRegisterComplete(uint Status, IntPtr pQueryContext, IntPtr pInstance);

    [StructLayout(LayoutKind.Sequential)]
    public struct DNS_SERVICE_REGISTER_REQUEST {
        public uint Version;
        public uint InterfaceIndex;
        public IntPtr pServiceInstance;
        public DnsServiceRegisterComplete pRegisterCompletionCallback;
        public IntPtr pQueryContext;
        public IntPtr hCredentials;
        public int unicastEnabled;
    }

    [DllImport("dnsapi.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr DnsServiceConstructInstance(
        string pServiceName, string pHostName, IntPtr pIpv4, IntPtr pIpv6,
        ushort wPort, ushort wPriority, ushort wWeight,
        uint dwPropertiesCount, string[] keys, string[] values);

    [DllImport("dnsapi.dll")]
    public static extern uint DnsServiceRegister(ref DNS_SERVICE_REGISTER_REQUEST pRequest, IntPtr pCancel);

    [DllImport("dnsapi.dll")]
    public static extern uint DnsServiceDeRegister(ref DNS_SERVICE_REGISTER_REQUEST pRequest, IntPtr pCancel);

    [DllImport("dnsapi.dll")]
    public static extern void DnsServiceFreeInstance(IntPtr pInstance);

    public static readonly DnsServiceRegisterComplete Callback = new DnsServiceRegisterComplete(OnComplete);

    private static void OnComplete(uint status, IntPtr ctx, IntPtr inst) {
        if (inst != IntPtr.Zero) DnsServiceFreeInstance(inst);
    }
}
"@

function Write-ValveLog([string]$Msg) {
    $line = "[$([DateTime]::UtcNow.ToString('o'))] [MacBook-First-Valve] $Msg`r`n"
    $logFile = Join-Path $StorageDir 'valve.log'
    try { [IO.File]::AppendAllText($logFile, $line, [Text.Encoding]::UTF8) } catch {}
}

function Get-SetupHash([string]$SetupId, [string]$Username) {
    if (-not $SetupId -or -not $Username) { return '' }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($SetupId + $Username.ToUpperInvariant()))
    $hash = [Security.Cryptography.SHA512]::Create().ComputeHash($bytes)
    return [Convert]::ToBase64String($hash, 0, 4)
}

Start-Sleep -Seconds 3
if (-not (Get-Process -Id $WatchPid -ErrorAction SilentlyContinue)) { exit 0 }

$ifIndex = [uint32]0
try {
    foreach ($ni in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        $props = $ni.GetIPProperties()
        foreach ($ua in $props.UnicastAddresses) {
            if ($ua.Address.ToString() -eq $IpAddress) {
                $v4p = $props.GetIPv4Properties()
                if ($v4p) { $ifIndex = [uint32]$v4p.Index }
                break
            }
        }
        if ($ifIndex -ne 0) { break }
    }
} catch {}

$ipOctets = $IpAddress.Split('.') | ForEach-Object { [byte][int]$_ }
$ipPtr = [Runtime.InteropServices.Marshal]::AllocHGlobal(4)
[Runtime.InteropServices.Marshal]::WriteInt32($ipPtr, [BitConverter]::ToInt32([byte[]]$ipOctets, 0))
$hostLocal = "$($env:COMPUTERNAME).local"

$registered = New-Object System.Collections.Generic.List[object]
$registeredHex = New-Object 'System.Collections.Generic.HashSet[string]'

try {
    $cfgPath = Join-Path $StorageDir 'config.json'
    $persistDir = Join-Path $StorageDir 'persist'
    while (Get-Process -Id $WatchPid -ErrorAction SilentlyContinue) {
        if (Test-Path -LiteralPath $cfgPath) {
            $cfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
            $bridges = @()
            if ($cfg.bridge -and $cfg.bridge.username -and $cfg.bridge.port) {
                $bridges += [pscustomobject]@{ username = [string]$cfg.bridge.username; port = [int]$cfg.bridge.port; fallbackName = [string]$cfg.bridge.name }
            }
            foreach ($p in @($cfg.platforms) + @($cfg.accessories)) {
                if ($p -and $p._bridge -and $p._bridge.username -and $p._bridge.port) {
                    $bridges += [pscustomobject]@{ username = [string]$p._bridge.username; port = [int]$p._bridge.port; fallbackName = [string]$p._bridge.name }
                }
            }

            foreach ($b in $bridges) {
                $hex = ($b.username -replace ':', '').ToUpperInvariant()
                if ($registeredHex.Contains($hex)) { continue }
                $accFile = Join-Path $persistDir "AccessoryInfo.$hex.json"
                if (-not (Test-Path -LiteralPath $accFile)) { continue }
                $acc = Get-Content -LiteralPath $accFile -Raw | ConvertFrom-Json
                if (-not $acc) { continue }

                $disp = if ($acc.displayName) { [string]$acc.displayName } else { $b.fallbackName }
                if (-not $disp) { continue }
                $cNum = if ($acc.configVersion) { [string]$acc.configVersion } else { '1' }
                $cat = if ($acc.category) { [string]$acc.category } else { '2' }
                $hasPairs = $false
                if ($acc.pairedClients) {
                    $hasPairs = @($acc.pairedClients.PSObject.Properties).Count -gt 0
                }
                $sf = if ($hasPairs) { '0' } else { '1' }
                $sh = Get-SetupHash ([string]$acc.setupID) $b.username

                $keys = [string[]]@('c#','ff','id','md','pv','s#','sf','ci','sh')
                $vals = [string[]]@($cNum,'0',$b.username.ToUpperInvariant(),'homebridge','1.1','1',$sf,$cat,$sh)

                $svcName = "$disp Win._hap._tcp.local"
                $inst = [WinMdns]::DnsServiceConstructInstance(
                    $svcName,
                    $hostLocal,
                    $ipPtr,
                    [IntPtr]::Zero,
                    [uint16]$b.port,
                    0,
                    0,
                    [uint32]$keys.Length,
                    $keys,
                    $vals
                )
                if ($inst -eq [IntPtr]::Zero) { continue }

                $req = New-Object WinMdns+DNS_SERVICE_REGISTER_REQUEST
                $req.Version = 1
                $req.InterfaceIndex = $ifIndex
                $req.pServiceInstance = $inst
                $req.pRegisterCompletionCallback = [WinMdns]::Callback
                $req.pQueryContext = [IntPtr]::Zero
                $req.hCredentials = [IntPtr]::Zero
                $req.unicastEnabled = 0

                $rc = [WinMdns]::DnsServiceRegister([ref]$req, [IntPtr]::Zero)
                if ($rc -eq 9506 -or $rc -eq 0) {
                    [void]$registeredHex.Add($hex)
                    $registered.Add([pscustomobject]@{ Req = $req; Inst = $inst; Name = $disp; Port = $b.port })
                    Write-ValveLog "Registered Windows native OS mDNS (Dnscache) for '$disp' ($($IpAddress):$($b.port) on ifIndex=$ifIndex)"
                } else {
                    [WinMdns]::DnsServiceFreeInstance($inst)
                }
            }
        }
        Start-Sleep -Seconds 3
    }
} finally {
    foreach ($item in $registered) {
        try {
            $r = $item.Req
            [WinMdns]::DnsServiceDeRegister([ref]$r, [IntPtr]::Zero) | Out-Null
            [WinMdns]::DnsServiceFreeInstance($item.Inst)
        } catch {}
    }
    Start-Sleep -Milliseconds 300
    [Runtime.InteropServices.Marshal]::FreeHGlobal($ipPtr)
}
'@
Set-Content -LiteralPath $nativeMdnsFile -Encoding UTF8 -Value $nativeMdnsSource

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

# 1. Ensure Windows Firewall allows ONLY encrypted Apple Home HAP bridges & mDNS over local home Wi-Fi (never exposing UI port 8581 or pairing ports 8998/8999/48000/48001 to other devices).
$lanCidrs = '192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,fe80::/10,localsubnet'
$existingHkPorts = ''
try {
  $hkRule = Get-NetFirewallRule -DisplayName 'Homebridge HomeKit (Local Wi-Fi)' -ErrorAction SilentlyContinue
  if ($hkRule) {
    $portFilter = $hkRule | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
    $existingHkPorts = ($portFilter.LocalPort -join ',')
  }
} catch {}
$hasSecureHomeKitFw = ($existingHkPorts -eq '51000-59999')
if ($hasSecureHomeKitFw) {
  Write-Host "-> Windows Firewall HomeKit-only & mDNS rules are already hardened (UI/pairing ports blocked from LAN)!" -ForegroundColor Green
} else {
  Write-Host ""
  Write-Host "-> Locking Windows Firewall rules so ONLY Apple Home HAP (51000-59999) & mDNS (5353) are reachable on Wi-Fi (blocking 8581/8999/48000/48001)..." -ForegroundColor Yellow
  $fwCmd = @(
    'netsh advfirewall firewall delete rule name="Homebridge" >nul 2>&1',
    'netsh advfirewall firewall delete rule name="Homebridge (Node.js)" >nul 2>&1',
    'netsh advfirewall firewall delete rule name="Homebridge mDNS (UDP 5353)" >nul 2>&1',
    'netsh advfirewall firewall delete rule name="Homebridge Sync Discovery (UDP 51825)" >nul 2>&1',
    'netsh advfirewall firewall delete rule name="Homebridge HomeKit (Local Wi-Fi)" >nul 2>&1',
    "netsh advfirewall firewall add rule name=`"Homebridge mDNS (UDP 5353)`" dir=in action=allow protocol=UDP localport=5353 remoteip=$lanCidrs profile=domain,private enable=yes",
    "netsh advfirewall firewall add rule name=`"Homebridge Sync Discovery (UDP 51825)`" dir=in action=allow protocol=UDP localport=51825 remoteip=$lanCidrs profile=domain,private enable=yes",
    "netsh advfirewall firewall add rule name=`"Homebridge HomeKit (Local Wi-Fi)`" dir=in action=allow protocol=TCP localport=51000-59999 remoteip=$lanCidrs profile=domain,private enable=yes"
  ) -join ' & '
  try {
    if (Test-IsAdmin) {
      & cmd.exe /d /c $fwCmd | Out-Null
    } else {
      $fwProc = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/c', $fwCmd) -Verb RunAs -Wait -PassThru -WindowStyle Hidden
      if ($fwProc.ExitCode -ne 0) { throw "netsh exited with code $($fwProc.ExitCode)" }
    }
    Write-Host "-> Locked Windows Firewall: UI & pairing ports are strictly local to this computer!" -ForegroundColor Green
  } catch {
    Write-Host "-> Warning: Windows Firewall update was declined or skipped ($($_.Exception.Message))." -ForegroundColor Yellow
  }
}

# 1b. Enforce strict owner-only NTFS read/write ACLs on ~/.homebridge and repository checkout so no other local account can read or modify Homebridge data.
function Lock-DirectoryOwnerOnly {
  param([Parameter(Mandatory = $true)][string]$TargetPath)
  if (-not (Test-Path -LiteralPath $TargetPath)) { return }
  $ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $keepSids = @('S-1-5-18', 'S-1-5-32-544', $ownerSid)
  & icacls.exe $TargetPath /inheritance:r `
    /grant:r "*S-1-5-18:(OI)(CI)(F)" "*S-1-5-32-544:(OI)(CI)(F)" "*$($ownerSid):(OI)(CI)(F)" /Q | Out-Null
  try {
    $curAcl = Get-Acl -LiteralPath $TargetPath
    foreach ($rule in @($curAcl.Access)) {
      try {
        $sidVal = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
      } catch {
        $sidVal = $rule.IdentityReference.Value
      }
      if ($sidVal -and ($keepSids -notcontains $sidVal)) {
        & icacls.exe $TargetPath /remove "*$sidVal" /Q | Out-Null
      }
    }
  } catch {}
  Get-ChildItem -LiteralPath $TargetPath -Force -ErrorAction SilentlyContinue | ForEach-Object {
    & icacls.exe $_.FullName /reset /T /C /Q | Out-Null
  }
}
Write-Host "-> Enforcing owner-only read/write NTFS permissions on $storageDir ..."
Lock-DirectoryOwnerOnly -TargetPath $storageDir
if ($repoRoot -and (Test-Path -LiteralPath $repoRoot)) {
  Lock-DirectoryOwnerOnly -TargetPath $repoRoot
}

# 2. Register automatic Standby Valve startup & launch cleanly under the current user account (works seamlessly on corporate & personal PCs with zero path ACL issues).
$startupDir = [Environment]::GetFolderPath('Startup')
if ([string]::IsNullOrWhiteSpace($startupDir) -and $env:APPDATA) {
  $startupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
}
$startupVbs = if ($startupDir) { Join-Path $startupDir 'Homebridge-AutoStart.vbs' } else { '' }

if (Test-IsAdmin -and (Test-Path -LiteralPath $storageDir)) {
  $svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -ne 'Stopped') {
    Stop-Service -Name 'Homebridge' -Force -ErrorAction SilentlyContinue
  }
}

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*hb-service.js*' -or $_.CommandLine -like '*windows-standby-valve.cjs*' -or $_.CommandLine -like '*childBridgeFork.js*' } |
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
    Write-Host "-> Configured automatic Windows Startup Standby Valve ($startupVbs)." -ForegroundColor Green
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
    Write-Host "-> Configured user logon Scheduled Task (Homebridge-AutoStart) for Standby Valve." -ForegroundColor Green
  } catch {}
}

$bgArgs = @()
if ($useSystemCa) { $bgArgs += '--use-system-ca' }
$bgArgs += @($valveScriptFile, $hbServiceJs, $storageDir, $globalModules)
$launchedDetached = $false
if ($startupVbs -and (Test-Path -LiteralPath $startupVbs)) {
  try {
    $wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $cimRes = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "`"$wscriptExe`" //B //NoLogo `"$startupVbs`"" } -ErrorAction Stop
    if ($cimRes.ReturnValue -eq 0 -and $cimRes.ProcessId) { $launchedDetached = $true }
  } catch {}
}
if (-not $launchedDetached) {
  Start-Process -FilePath $nodeExe -ArgumentList $bgArgs -WindowStyle Hidden | Out-Null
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
Write-Host "  1. Zero-QR & Zero-MacBook Touch: Windows keeps your pairing locally—you never need to touch your MacBook again!"
Write-Host "     (Only if you add brand-new TELUS sensors later, run: powershell -ExecutionPolicy Bypass -File start-windows.ps1 -ResyncFromMac)"
Write-Host "  2. Test Windows directly: Close MacBook lid (or run 'sudo hb-service stop' on Mac), wait ~30s, then check"
Write-Host "     the Accessories tab in http://localhost:8581 on Windows—all 15 TELUS devices load with no second QR scan!"
Write-Host "  3. Switch back to MacBook: Just open your MacBook Pro (Windows Valve auto-stops Windows in ~10s),"
Write-Host "     or manually stop Windows anytime in Admin PowerShell: hb-service stop  (or: hb-service uninstall)."
