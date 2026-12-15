$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  TELUS Security -> Apple Home (Automatic Windows Setup)  " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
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
New-Item -ItemType Directory -Path $storageDir -Force | Out-Null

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
  Write-Host "  (Or press Enter to skip and set it up in the browser)   "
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
$escapedStorage = $storageDir.Replace("'", "''")
$escapedGlobalModules = $globalModules.Replace("'", "''")
$escapedNpmPrefix = $npmPrefix.Replace("'", "''")
$escapedAppData = ($env:APPDATA | Out-String).Trim().Replace("'", "''")
$escapedLocalAppData = ($env:LOCALAPPDATA | Out-String).Trim().Replace("'", "''")
$escapedUserProfile = ($env:USERPROFILE | Out-String).Trim().Replace("'", "''")
$caFlagLiteral = if ($useSystemCa) { "'--use-system-ca'" } else { '' }
$useSystemCaLiteral = if ($useSystemCa) { '$true' } else { '$false' }

Set-Content -LiteralPath $adminHelper -Encoding UTF8 -Value @"
`$ErrorActionPreference = 'Stop'
& netsh.exe advfirewall firewall delete rule name="Homebridge (Node.js)" *> `$null
& netsh.exe advfirewall firewall add rule name="Homebridge (Node.js)" dir=in action=allow program="$nodeExe" remoteip=localsubnet profile=domain,private enable=yes | Out-Null

`$svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
if (-not `$svc) {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { `$_.CommandLine -like '*hb-service.js*' } |
    ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
  & '$escapedNode' $caFlagLiteral '$escapedHbService' install -U '$escapedStorage'
}

`$svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
if (-not `$svc) {
  throw 'Homebridge Windows Service was not registered.'
}

`$regParams = 'HKLM:\SYSTEM\CurrentControlSet\Services\Homebridge\Parameters'
if (Test-Path -LiteralPath `$regParams) {
  `$extraEnv = @(
    'UIX_STORAGE_PATH=$escapedStorage',
    'UIX_CUSTOM_PLUGIN_PATH=$escapedGlobalModules',
    'NODE_PATH=$escapedGlobalModules',
    'NPM_CONFIG_PREFIX=$escapedNpmPrefix',
    'APPDATA=$escapedAppData',
    'LOCALAPPDATA=$escapedLocalAppData',
    'USERPROFILE=$escapedUserProfile'
  )
  if ($useSystemCaLiteral) {
    `$extraEnv += 'NODE_USE_SYSTEM_CA=1'
    `$extraEnv += 'NODE_OPTIONS=--use-system-ca'
  }
  Set-ItemProperty -LiteralPath `$regParams -Name 'AppEnvironmentExtra' -Type MultiString -Value `$extraEnv
}

Restart-Service -Name 'Homebridge' -Force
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
  Write-Host "-> Registering Homebridge Windows Service & local Wi-Fi firewall rule (click Yes if Windows UAC asks)..."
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
  Write-Host "-> Registered Homebridge Windows Service (auto-starts on every boot) and local Wi-Fi firewall rule!" -ForegroundColor Green
} catch {
  Write-Host "-> Administrator service setup skipped ($($_.Exception.Message)); enabling user-mode auto-start instead..." -ForegroundColor Yellow
  $vbsNode = $nodeExe.Replace('"', '""')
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
shell.Run """$vbsNode"" $vbsCaArg""$vbsScript"" run -I -U ""$vbsStorage"" -P ""$vbsMods""", 0, False
"@
      Set-Content -LiteralPath $startupVbs -Encoding ASCII -Value $vbsContent
      $autoStartRegistered = $true
      Write-Host "-> Added Windows Startup launcher ($startupVbs) so Homebridge starts automatically whenever you sign in." -ForegroundColor Green
    } catch {}
  }

  if (-not $autoStartRegistered) {
    try {
      $taskArgs = @()
      if ($useSystemCa) { $taskArgs += '--use-system-ca' }
      $taskArgs += @("`"$hbServiceJs`"", 'run', '-I', '-U', "`"$storageDir`"", '-P', "`"$globalModules`"")
      $action = New-ScheduledTaskAction -Execute $nodeExe -Argument ($taskArgs -join ' ')
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
      Register-ScheduledTask -TaskName 'Homebridge-AutoStart' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
      $autoStartRegistered = $true
      Write-Host "-> Registered user logon Scheduled Task (Homebridge-AutoStart) so Homebridge starts automatically on sign-in." -ForegroundColor Green
    } catch {
      Write-Host "-> Could not register Startup item; starting Homebridge in the background for this session." -ForegroundColor Yellow
    }
  }

  if (-not (Test-PortOpen -Port 8581)) {
    $bgArgs = @()
    if ($useSystemCa) { $bgArgs += '--use-system-ca' }
    $bgArgs += @($hbServiceJs, 'run', '-I', '-U', $storageDir, '-P', $globalModules)
    Start-Process -FilePath $nodeExe -ArgumentList $bgArgs -WindowStyle Hidden | Out-Null
  }
  Write-Host "   Note: if your iPhone cannot discover Homebridge over Wi-Fi, allow node.exe through Windows Firewall on Private/Domain networks." -ForegroundColor Yellow
} finally {
  Remove-Item -LiteralPath $adminHelper -Force -ErrorAction SilentlyContinue
}

Write-Host "-> Waiting for Homebridge UI on http://localhost:8581 ..."
for ($i = 0; $i -lt 35; $i++) {
  try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8581' -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -eq 200) { break }
  } catch {}
  Start-Sleep -Seconds 1
}

Write-Host ""
Write-Host "-> Opening Homebridge UI in your browser..." -ForegroundColor Green
Start-Process 'http://localhost:8581'

Write-Host ""
Write-Host "Done! Homebridge is running on http://localhost:8581 and starts automatically with Windows." -ForegroundColor Green
Write-Host "In Homebridge UI -> Plugins -> Bridge Settings (wrench icon), scan the Child Bridge QR code with Apple Home on your iPhone!" -ForegroundColor Cyan
Write-Host "(Reminder: keep only one computer—either this Windows PC or your MacBook Pro—actively running the same Alarm.com login at a time.)" -ForegroundColor DarkGray
