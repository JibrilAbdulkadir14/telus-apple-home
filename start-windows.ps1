$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host "  TELUS Security -> Apple Home (Windows Secondary Standby Setup)  " -ForegroundColor Cyan
Write-Host "  MACBOOK PRO = PRIMARY  |  WINDOWS PC = AUTOMATIC STANDBY VALVE  " -ForegroundColor Cyan
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "How MacBook-First Standby Valve & Seamless Sync Work:" -ForegroundColor Yellow
Write-Host "  1. Sync without re-scanning QR codes (one-time optional):"
Write-Host "     Download a backup (.tar.gz) from your MacBook (http://localhost:8581 -> ... > Backup & Restore)"
Write-Host "     and restore it on Windows (either place it in Downloads before running this script, or upload it in Windows UI)."
Write-Host "  2. Pause your MacBook Pro first when testing Windows directly:"
Write-Host "     Close the lid / shut down so your MacBook is asleep, OR run in Mac Terminal:"
Write-Host "       sudo hb-service stop"
Write-Host "  3. Verify on Windows without duplicating iPhone accessories:"
Write-Host "     When http://localhost:8581 opens on Windows, click the Accessories tab—seeing all 15 TELUS"
Write-Host "     devices load confirms Windows works 100% without scanning a second QR code!"
Write-Host "  4. Automatic MacBook-First Valve + Manual Stop:"
Write-Host "     - AUTOMATIC: If your MacBook Pro is ON at home, this Windows valve automatically turns OFF"
Write-Host "       Windows Homebridge (within ~10s) so both computers NEVER sign into Alarm.com twice!"
Write-Host "     - MANUAL (anytime in Admin PowerShell): hb-service stop   (or: hb-service uninstall)"
Write-Host "       Then open your MacBook Pro (or run: sudo hb-service start  if stopped manually)."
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
  if ($LASTEXITCODE -eq 0) { $useSystemCa = $true }
} catch {}
$nodeCaArgs = if ($useSystemCa) { @('--use-system-ca') } else { @() }

Write-Host "-> Using Node.js $(& $nodeExe -v) and npm $(& $nodeExe $npmCli -v)"

$npmPrefix = (& $nodeExe @nodeCaArgs $npmCli prefix -g).Trim()
$env:Path = "$npmPrefix;$env:Path"
$globalModules = Join-Path $npmPrefix 'node_modules'
$hbServiceJs = Join-Path $globalModules 'homebridge-config-ui-x\dist\bin\hb-service.js'

if (-not (Test-Path -LiteralPath $hbServiceJs) -or -not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge'))) {
  Write-Host "-> Installing Homebridge and Homebridge UI..."
  & $nodeExe @nodeCaArgs $npmCli install -g `
    "--allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor" `
    homebridge homebridge-config-ui-x
  if ($LASTEXITCODE -ne 0) { throw "Failed to install Homebridge and Homebridge UI." }
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-node-alarm-dot-com'))) {
  Write-Host "-> Installing TELUS / Alarm.com Homebridge plugin..."
  & $nodeExe @nodeCaArgs $npmCli install -g homebridge-node-alarm-dot-com
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-node-alarm-dot-com." }
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-qolsys'))) {
  Write-Host "-> Installing Qolsys local Homebridge plugin..."
  & $nodeExe @nodeCaArgs $npmCli install -g --ignore-scripts homebridge-qolsys
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-qolsys." }
}

$storageDir = Join-Path $env:USERPROFILE '.homebridge'
$configFile = Join-Path $storageDir 'config.json'
$startupOptsFile = Join-Path $storageDir '.uix-hb-service-homebridge-startup.json'
$valveScriptFile = Join-Path $storageDir 'windows-standby-valve.cjs'
New-Item -ItemType Directory -Path $storageDir -Force | Out-Null

# Optional automatic MacBook .tar.gz backup import if found in Downloads.
$downloadsDir = Join-Path $env:USERPROFILE 'Downloads'
if ((Test-Path -LiteralPath $downloadsDir -ErrorAction SilentlyContinue) -and (Get-Command tar.exe -ErrorAction SilentlyContinue)) {
  $latestBackup = Get-ChildItem -LiteralPath $downloadsDir -Filter 'homebridge-backup-*.tar.gz' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if ($latestBackup) {
    try {
      Write-Host ""
      $restoreAns = Read-Host "Found MacBook backup '$($latestBackup.Name)' in Downloads. Restore it now so iPhone pairs with zero QR re-scan? (y/N)"
      if ($restoreAns -match '^(?i)y(?:es)?$') {
        $tmpRestore = Join-Path ([IO.Path]::GetTempPath()) ("hb-restore-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmpRestore -Force | Out-Null
        try {
          & tar.exe -xzf $latestBackup.FullName -C $tmpRestore
          $extractedStorage = Join-Path $tmpRestore 'storage'
          if (-not (Test-Path -LiteralPath (Join-Path $extractedStorage 'config.json'))) {
            throw "Archive did not contain storage/config.json."
          }
          Get-ChildItem -LiteralPath $extractedStorage -Force | Where-Object {
            $_.Name -notin @('nssm.exe', 'homebridge.log', '.uix-secrets', 'node_modules')
          } | ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination $storageDir -Recurse -Force
          }
          Write-Host "-> Restored MacBook backup '$($latestBackup.Name)' into $storageDir!" -ForegroundColor Green
        } finally {
          Remove-Item -LiteralPath $tmpRestore -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
    } catch {
      Write-Host "-> Backup restore skipped: $($_.Exception.Message)" -ForegroundColor Yellow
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
      return JSON.parse(fs.readFileSync(valveStateFile, 'utf8')) || {};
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

function verifyRemoteHomebridgeUi(ip, localIps, timeoutMs = 950) {
  return new Promise(resolve => {
    if (!ip || localIps.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.')) {
      return resolve(false);
    }
    let settled = false;
    const done = val => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const req = http.get({ host: ip, port: 8581, path: '/', timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (body.length < 8192) body += chunk;
      });
      res.on('end', () => {
        const isHb = res.statusCode === 200 && body.includes('<title>Homebridge</title>') && body.includes('<app-root>');
        done(isHb);
      });
    });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
  });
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
        logValve(`Entered STANDBY mode — MacBook Pro (${check.ip}) is Primary.`);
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
& netsh.exe advfirewall firewall delete rule name="Homebridge (Node.js)" *> `$null
& netsh.exe advfirewall firewall add rule name="Homebridge (Node.js)" dir=in action=allow program="$nodeExe" remoteip=localsubnet profile=domain,private enable=yes | Out-Null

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
  Write-Host "-> Registering Homebridge Standby Valve Windows Service & firewall rule (click Yes if Windows UAC asks)..."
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
Write-Host "  1. Sync without QR re-scan: Download backup (.tar.gz) on MacBook (http://localhost:8581 -> ... > Backup & Restore)"
Write-Host "     and restore it on Windows (http://localhost:8581 -> ... > Backup & Restore)."
Write-Host "  2. Test Windows directly: Close MacBook lid (or run 'sudo hb-service stop' on Mac), then check the"
Write-Host "     Accessories tab in http://localhost:8581 on Windows—all 15 TELUS devices load with no second QR scan!"
Write-Host "  3. Switch back to MacBook: Just open your MacBook Pro (Windows Valve auto-stops Windows in ~10s),"
Write-Host "     or manually stop Windows anytime in Admin PowerShell: hb-service stop  (or: hb-service uninstall)."
