param(
  [switch]$Disable
)

$ErrorActionPreference = 'Stop'

Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host "  Sony Bravia TV — Individual Apple Home Buttons (Windows Setup)  " -ForegroundColor Cyan
Write-Host "  Navigation • Volume Slider • Mute • Playback (Zero TELUS Touch) " -ForegroundColor Cyan
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host ""

if ($env:OS -ne 'Windows_NT') {
  throw "This script is for Windows 10/11. On macOS, run sony-buttons-mac.command."
}

$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$extraPaths = @(
  (Join-Path $env:ProgramFiles 'nodejs'),
  (Join-Path $env:LOCALAPPDATA 'Programs\nodejs')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
$env:Path = (@($userPath, $machinePath) + $extraPaths | Where-Object { $_ }) -join ';'

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js not found. Run start-windows.ps1 first."
}
$nodeExe = $nodeCmd.Source
$nodeDir = Split-Path -Parent $nodeExe
$npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
$npmPrefix = (& $nodeExe $npmCli prefix -g).Trim()
$globalModules = Join-Path $npmPrefix 'node_modules'
$braviaDir = Join-Path $globalModules 'homebridge-bravia-enhanced'

if (-not (Test-Path -LiteralPath $braviaDir)) {
  Write-Host "-> Installing Sony Bravia TV Homebridge plugin..."
  & $nodeExe $npmCli install -g homebridge-bravia-enhanced@latest
  if ($LASTEXITCODE -ne 0) { throw "Failed to install homebridge-bravia-enhanced." }
}

$storageDir = Join-Path $env:USERPROFILE '.homebridge'
$configFile = Join-Path $storageDir 'config.json'
if (-not (Test-Path -LiteralPath $configFile)) {
  throw "Could not find $configFile. Run start-windows.ps1 first."
}

function Invoke-NodeCjs {
  param([Parameter(Mandatory = $true)][string]$Source)
  $tmpCjs = Join-Path ([IO.Path]::GetTempPath()) ("hb-sony-btns-" + [guid]::NewGuid().ToString('N') + '.cjs')
  try {
    [IO.File]::WriteAllText($tmpCjs, $Source, (New-Object System.Text.UTF8Encoding($false)))
    $out = & $nodeExe $tmpCjs
    if ($LASTEXITCODE -ne 0) {
      throw "Node helper exited with code $LASTEXITCODE"
    }
    return ($out -join "`n")
  } finally {
    Remove-Item -LiteralPath $tmpCjs -Force -ErrorAction SilentlyContinue
  }
}

if (-not $Disable) {
  Write-Host "-> Adding individual Navigation, Volume, Mute & Playback IRCC buttons to homebridge-bravia-enhanced..."
  $env:HB_BRAVIA_INDEX = Join-Path $braviaDir 'index.js'
  $patchBraviaScript = @'
const fs = require('node:fs');
const fp = process.env.HB_BRAVIA_INDEX;
const MARKER = '// TELUS-SONY-BUTTONS-PATCH-V1';
let src = fs.readFileSync(fp, 'utf8').replace(/\r\n/g, '\n');
if (!src.startsWith(MARKER)) {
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
  src = src.replace(
    'if (keys && !keys[key]) return;',
    'if (keys && !keys[key] && !v.alwaysButton) return;'
  );
  src = src.replace(
    'if (this.power) this.sendRemoteFunction(key);',
    'this.sendRemoteFunction(key);'
  );
  fs.writeFileSync(fp, MARKER + '\n' + src, 'utf8');
}
'@
  try {
    Invoke-NodeCjs $patchBraviaScript | Out-Null
  } finally {
    Remove-Item Env:\HB_BRAVIA_INDEX -ErrorAction SilentlyContinue
  }
}

$modeStr = if ($Disable) { 'disable' } else { 'enable' }
Write-Host "-> Updating Sony Bravia TV config in $configFile (mode: $modeStr, zero touch to TELUS Security)..."
$env:HB_STORAGE_CONFIG = $configFile
$env:HB_SONY_MODE = $modeStr
$updateBraviaCfgScript = @'
const fs = require('node:fs');
const file = process.env.HB_STORAGE_CONFIG;
const enable = process.env.HB_SONY_MODE === 'enable';
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
const platforms = Array.isArray(cfg.platforms) ? cfg.platforms : [];
const bravia = platforms.find(p => p && p.platform === 'BraviaPlatform');
if (!bravia || !Array.isArray(bravia.tvs) || bravia.tvs.length === 0) {
  console.error('No Sony Bravia TVs found in BraviaPlatform.tvs yet. Turn on your Sony TV and run start-windows.ps1 first.');
  process.exit(1);
}
for (const tv of bravia.tvs) {
  if (!tv || typeof tv !== 'object') continue;
  if (enable) {
    tv.soundoutput = tv.soundoutput || 'speaker';
    tv.volumeAccessory = true;
    tv.volumeAccessoryType = tv.volumeAccessoryType || 'fan';
    tv.muteSwitch = true;
    if (tv.volumeUI === undefined) tv.volumeUI = true;
    tv.functionsAccessory = true;
    console.log('   + Enabled Volume/Mute & Individual Remote Buttons for "' + tv.name + '" (' + tv.ip + ')');
  } else {
    tv.volumeAccessory = false;
    tv.muteSwitch = false;
    tv.functionsAccessory = false;
    console.log('   - Disabled extra Volume/Mute & Individual Remote Buttons for "' + tv.name + '" (' + tv.ip + ')');
  }
}
fs.writeFileSync(file, JSON.stringify(cfg, null, 4) + '\n', 'utf8');
'@
try {
  Invoke-NodeCjs $updateBraviaCfgScript | Write-Host
} finally {
  Remove-Item Env:\HB_STORAGE_CONFIG, Env:\HB_SONY_MODE -ErrorAction SilentlyContinue
}

# If Homebridge child is actively running on Windows right now (MacBook asleep), restart child cleanly so changes take effect;
# if Windows is paused in MacBook-First Standby mode, leave Standby Valve untouched so both machines never log in together.
$hbChildProc = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*hb-service.js*run*' }
if ($hbChildProc) {
  Write-Host "-> Restarting active Windows Homebridge process so new Sony Bravia controls load immediately..."
  $hbChildProc | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} else {
  $svc = Get-Service -Name 'Homebridge' -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -eq 'Running') {
    Restart-Service -Name 'Homebridge' -Force -ErrorAction SilentlyContinue
  } else {
    Write-Host "-> Windows Standby Valve is currently paused (MacBook Primary active or idle); config & plugin patch are saved for next failover." -ForegroundColor Yellow
  }
}

Write-Host ""
if (-not $Disable) {
  Write-Host "Done! Individual Sony Bravia controls are configured on Windows:" -ForegroundColor Green
  Write-Host "  - If MacBook Pro is your Primary, run sony-buttons-mac.command on MacBook first, add '<TV Name> Volume' & '<TV Name> Functions'"
  Write-Host "    once in Apple Home (+ -> Add Accessory -> More Options), then run 'start-windows.ps1 -ResyncFromMac' + this script on Windows."
  Write-Host "  - If running standalone on Windows, open Apple Home -> '+' -> Add Accessory -> More Options and add '<TV Name> Volume' & '<TV Name> Functions'."
} else {
  Write-Host "Done! Extra Sony Bravia button accessories have been disabled on Windows." -ForegroundColor Green
}
