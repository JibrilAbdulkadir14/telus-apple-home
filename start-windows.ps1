$ErrorActionPreference = 'Stop'

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  TELUS Security -> Apple Home (Automatic Windows Setup)  " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

function Refresh-UserPath {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$userPath;$machinePath"
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

Refresh-UserPath

$needNode = $true
if (Get-Command node.exe -ErrorAction SilentlyContinue) {
  $major = [int]((& node.exe -p "process.versions.node.split('.')[0]").Trim())
  if ($major -ge 20) { $needNode = $false }
}

if ($needNode) {
  Write-Host "-> Node.js 20+ not found. Installing official Node.js LTS via winget..." -ForegroundColor Yellow
  if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
    throw "winget is not available. Install Node.js LTS from https://nodejs.org/ and rerun."
  }
  & winget.exe install --exact --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
  Refresh-UserPath
}

$nodeExe = (Get-Command node.exe).Source
$nodeDir = Split-Path -Parent $nodeExe
$npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
if (-not (Test-Path -LiteralPath $npmCli)) {
  throw "Could not find npm-cli.js alongside $nodeExe."
}

Write-Host "-> Using Node.js $(& $nodeExe -v)"

$npmPrefix = (& $nodeExe $npmCli prefix -g).Trim()
$env:Path = "$npmPrefix;$env:Path"
$globalModules = Join-Path $npmPrefix 'node_modules'
$hbServiceJs = Join-Path $globalModules 'homebridge-config-ui-x\dist\bin\hb-service.js'

if (-not (Test-Path -LiteralPath $hbServiceJs) -or -not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge'))) {
  Write-Host "-> Installing Homebridge and Homebridge UI..."
  & $nodeExe --use-system-ca $npmCli install -g `
    "--allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor" `
    homebridge homebridge-config-ui-x
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-node-alarm-dot-com'))) {
  Write-Host "-> Installing TELUS / Alarm.com Homebridge plugin..."
  & $nodeExe --use-system-ca $npmCli install -g homebridge-node-alarm-dot-com
}

if (-not (Test-Path -LiteralPath (Join-Path $globalModules 'homebridge-qolsys'))) {
  Write-Host "-> Installing Qolsys local Homebridge plugin..."
  & $nodeExe --use-system-ca $npmCli install -g --ignore-scripts homebridge-qolsys
}

$storageDir = Join-Path $env:USERPROFILE '.homebridge'
$configFile = Join-Path $storageDir 'config.json'
New-Item -ItemType Directory -Path $storageDir -Force | Out-Null

# Detect primary physical home Wi-Fi or Ethernet interface.
$env:HB_STORAGE_CONFIG = $configFile
$detectedAdapter = (& $nodeExe -e "
  const os = require('node:os');
  const skipPrefix = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg)/i;
  const skipSub = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;
  const list = [];
  for (const [raw, addrs] of Object.entries(os.networkInterfaces() || {})) {
    const name = raw.trim();
    if (!name || skipPrefix.test(name) || skipSub.test(name)) continue;
    const v4 = (addrs || []).find(a => (a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.'));
    if (!v4) continue;
    list.push({ name, virtual: v4.address === '192.168.56.1' });
  }
  list.sort((a, b) => Number(a.virtual) - Number(b.virtual));
  process.stdout.write(list[0]?.name || '');
").Trim()

$hasPluginConfig = (& $nodeExe -e "
  const fs = require('node:fs');
  try {
    const c = JSON.parse(fs.readFileSync(process.env.HB_STORAGE_CONFIG, 'utf8'));
    const ok = Array.isArray(c.platforms) && c.platforms.some(p => p.platform === 'Alarmdotcom' || p.platform === 'QolsysPanel');
    process.stdout.write(ok ? '1' : '0');
  } catch { process.stdout.write('0'); }
").Trim()

if ($hasPluginConfig -eq '0') {
  Write-Host ""
  Write-Host "----------------------------------------------------------"
  Write-Host "  Optional: Pre-configure your TELUS / Alarm.com login    "
  Write-Host "  (Or press Enter to skip and set it up in the browser)   "
  Write-Host "----------------------------------------------------------"
  $adcUser = Read-Host "Alarm.com Login Name"
  $adcPassPlain = ''
  $adcMfa = ''
  if (-not [string]::IsNullOrWhiteSpace($adcUser)) {
    $secPass = Read-Host "Alarm.com Password" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
    try { $adcPassPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    $adcMfa = Read-Host "2FA Cookie (twoFactorAuthenticationId, or Enter if none)"
  }

  $env:HB_BIND_IFACE = $detectedAdapter
  $env:HB_ADC_USER = $adcUser
  $env:HB_ADC_PASS = $adcPassPlain
  $env:HB_ADC_MFA = $adcMfa

  & $nodeExe -e "
    const fs = require('node:fs');
    const crypto = require('node:crypto');
    const file = process.env.HB_STORAGE_CONFIG;
    const iface = (process.env.HB_BIND_IFACE || '').trim();
    const hex = () => crypto.randomInt(0, 256).toString(16).toUpperCase().padStart(2, '0');
    const makeMac = () => ['0E', hex(), hex(), hex(), hex(), hex()].join(':');
    const makePin = () => {
      const raw = String(crypto.randomInt(10000000, 100000000));
      return raw.slice(0, 3) + '-' + raw.slice(3, 5) + '-' + raw.slice(5);
    };

    let cfg = {};
    if (fs.existsSync(file)) {
      try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { cfg = {}; }
    }
    const mainMac = cfg.bridge?.username || makeMac();
    const suffix = mainMac.slice(-5).replace(':', '');
    cfg.bridge = {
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
    }
    fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + '\n', 'utf8');
  "
  Remove-Item Env:\HB_ADC_USER, Env:\HB_ADC_PASS, Env:\HB_ADC_MFA -ErrorAction SilentlyContinue
}

# Register automatic startup + Windows Firewall rule.
$serviceInstalled = $false
$startupVbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'Homebridge-AutoStart.vbs'

$adminHelper = Join-Path $env:TEMP "hb-admin-setup-$([guid]::NewGuid().ToString('N')).ps1"
$escapedNode = $nodeExe.Replace("'", "''")
$escapedHbService = $hbServiceJs.Replace("'", "''")
$escapedStorage = $storageDir.Replace("'", "''")

Set-Content -LiteralPath $adminHelper -Encoding UTF8 -Value @"
`$ErrorActionPreference = 'Stop'
& netsh.exe advfirewall firewall delete rule name="Homebridge (Node.js)" *> `$null
& netsh.exe advfirewall firewall add rule name="Homebridge (Node.js)" dir=in action=allow program="$nodeExe" remoteip=localsubnet profile=domain,private enable=yes | Out-Null
`$svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
if (-not `$svc) {
  & '$escapedNode' '$escapedHbService' install -U '$escapedStorage'
} else {
  & '$escapedNode' '$escapedHbService' restart -U '$escapedStorage'
}
"@

try {
  Write-Host ""
  Write-Host "-> Setting up Windows Service auto-start & local Wi-Fi firewall rule (click Yes if Windows UAC asks)..."
  if (Test-IsAdmin) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $adminHelper
  } else {
    $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $adminHelper) -Verb RunAs -Wait -PassThru
    if ($proc.ExitCode -ne 0) { throw "Admin helper exited with code $($proc.ExitCode)" }
  }
  $serviceInstalled = [bool](Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue)
  if ($serviceInstalled -and (Test-Path -LiteralPath $startupVbs)) {
    Remove-Item -LiteralPath $startupVbs -Force -ErrorAction SilentlyContinue
  }
  Write-Host "-> Registered Homebridge Windows Service (starts automatically on every boot) and firewall rule!" -ForegroundColor Green
} catch {
  Write-Host "-> Administrator access unavailable; enabling user-mode Startup folder auto-start instead..." -ForegroundColor Yellow
  $vbsNode = $nodeExe.Replace('"', '""')
  $vbsScript = $hbServiceJs.Replace('"', '""')
  $vbsStorage = $storageDir.Replace('"', '""')
  $vbsContent = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$vbsNode"" --use-system-ca ""$vbsScript"" run -I -U ""$vbsStorage""", 0, False
"@
  Set-Content -LiteralPath $startupVbs -Encoding ASCII -Value $vbsContent
  & wscript.exe $startupVbs
  Write-Host "-> Added user Startup launcher ($startupVbs) so Homebridge starts automatically whenever you sign into Windows." -ForegroundColor Green
  Write-Host "   Note: for iPhones to connect over Wi-Fi, allow node.exe through Windows Firewall on your local network." -ForegroundColor Yellow
} finally {
  Remove-Item -LiteralPath $adminHelper -Force -ErrorAction SilentlyContinue
}

Write-Host "-> Waiting for Homebridge UI on http://localhost:8581 ..."
for ($i = 0; $i -lt 30; $i++) {
  try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8581' -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -eq 200) { break }
  } catch {}
  Start-Sleep -Seconds 1
}

Write-Host ""
Write-Host "-> Opening http://localhost:8581 in your browser..." -ForegroundColor Green
Start-Process 'http://localhost:8581'
Write-Host "Done! Homebridge is running and configured to start automatically on Windows." -ForegroundColor Green
