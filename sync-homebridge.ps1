param(
  [string]$Pair = '',
  [string]$PeerIp = '',
  [switch]$ShowToken
)

$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
  throw "sync-homebridge.ps1 is for Windows. On macOS, run: bash ./sync-homebridge.command"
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
  throw "Node.js not found. Run powershell -File .\start-windows.ps1 first."
}
$nodeExe = $nodeCmd.Source

$repoRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($repoRoot)) {
  $repoRoot = (Get-Location).Path
}
$storageDir = Join-Path $env:USERPROFILE '.homebridge'
New-Item -ItemType Directory -Path $storageDir -Force | Out-Null

$lanSyncSrc = Join-Path $repoRoot 'lan-sync.cjs'
$lanSyncDest = Join-Path $storageDir 'lan-sync.cjs'
if (Test-Path -LiteralPath $lanSyncSrc) {
  Copy-Item -LiteralPath $lanSyncSrc -Destination $lanSyncDest -Force
}

# Ensure Standby Valve + Encrypted LAN Sync daemon is running on Windows
$portalUp = $false
try {
  $chk = Invoke-WebRequest -Uri 'http://127.0.0.1:48002/api/status' -Headers @{ Host = 'localhost:48002' } -UseBasicParsing -TimeoutSec 2
  if ($chk.StatusCode -eq 200) { $portalUp = $true }
} catch {}

if (-not $portalUp) {
  $ensureScript = Join-Path $storageDir 'ensure-windows-valve.cjs'
  if (Test-Path -LiteralPath $ensureScript) {
    & $nodeExe $ensureScript | Out-Null
    for ($i = 0; $i -lt 16; $i++) {
      Start-Sleep -Milliseconds 500
      try {
        $chk = Invoke-WebRequest -Uri 'http://127.0.0.1:48002/api/status' -Headers @{ Host = 'localhost:48002' } -UseBasicParsing -TimeoutSec 1
        if ($chk.StatusCode -eq 200) { $portalUp = $true; break }
      } catch {}
    }
  }
}

$env:HB_SYNC_STORAGE = $storageDir
$env:HB_PAIR_TOKEN = $Pair
$env:HB_PEER_IP = $PeerIp
$env:HB_SHOW_TOKEN = if ($ShowToken) { '1' } else { '0' }

$runnerSource = @'
const http = require('node:http');
const path = require('node:path');
const { LanSyncNode } = require(path.join(process.env.HB_SYNC_STORAGE, 'lan-sync.cjs'));

function callPortal(method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const raw = bodyObj ? JSON.stringify(bodyObj) : '';
    const req = http.request({
      host: '127.0.0.1',
      port: 48002,
      path: urlPath,
      method,
      timeout: 20000,
      headers: {
        Host: 'localhost:48002',
        Origin: 'http://localhost:48002',
        ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {})
      }
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { reject(new Error(data || ('HTTP ' + res.statusCode))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Local sync daemon timeout')); });
    if (raw) req.write(raw);
    req.end();
  });
}

(async () => {
  const storageDir = process.env.HB_SYNC_STORAGE;
  const pairToken = (process.env.HB_PAIR_TOKEN || '').trim();
  const peerIp = (process.env.HB_PEER_IP || '').trim() || null;
  const showToken = process.env.HB_SHOW_TOKEN === '1';

  let st = null;
  let sync = null;
  try {
    if (pairToken) {
      const r = await callPortal('POST', '/api/pair', { token: pairToken, peerIp });
      if (!r.body?.ok) throw new Error(r.body?.error || 'Pairing failed');
      st = r.body.status;
      sync = r.body.sync;
    } else {
      const r = await callPortal('POST', '/api/sync-now', { peerIp });
      st = r.body.status;
      sync = r.body.sync;
    }
  } catch {
    // Fallback direct one-shot sync if background daemon is not running yet
    const direct = new LanSyncNode({ storageDir, role: 'windows', syncPort: 0, portalPort: 0, enableWatcher: false, enableDiscovery: false });
    if (pairToken) direct.setPairingToken(pairToken);
    sync = await direct.syncWithPeer({ candidateIp: peerIp, targetPort: 51825 });
    st = direct.getInventorySummary();
  }

  console.log('==================================================================');
  console.log('  Windows <-> MacBook Encrypted Homebridge Sync (Windows Standby) ');
  console.log('==================================================================');
  console.log('  Key Fingerprint   : #' + st.keyFingerprint);
  if (sync && sync.ok) {
    console.log('  Sync Status       : SYNCED with ' + sync.peerRole + ' (' + sync.peerIp + ')');
    console.log('  Pulled to Windows : ' + sync.appliedLocally.length + ' file(s)');
    console.log('  Pushed to MacBook : ' + sync.pushedToPeer.length + ' file(s)');
  } else {
    console.log('  Sync Status       : ' + (sync?.error || sync?.reason || 'Waiting for MacBook Pro on Wi-Fi'));
  }
  console.log('  Dyson Smart Home  : ' + st.dysonCount + ' device(s) configured');
  console.log('  Whirlpool Laundry : ' + (st.whirlpoolPaired ? 'PAIRED (AES-256-GCM Vault)' : 'Ready to pair at http://localhost:48001/pair'));
  console.log('  Peloton Bike      : ' + (st.pelotonPaired ? 'PAIRED (AES-256-GCM Vault)' : 'Ready to pair at http://localhost:48003/pair'));
  for (const tv of (st.sonyTvs || [])) {
    const flags = [tv.functionsAccessory ? 'Functions ON' : 'Functions off', tv.muteSwitch ? 'Mute ON' : 'Mute off'].join(', ');
    console.log('  Sony Bravia TV    : ' + tv.name + ' (' + tv.ip + ') [' + flags + ']');
  }

  if (showToken || (!sync?.ok && String(sync?.error || '').includes('mismatch'))) {
    const helper = new LanSyncNode({ storageDir, role: 'windows', enableWatcher: false, enableDiscovery: false });
    const tok = helper.getPairingToken();
    console.log('');
    console.log('  One-Time MacBook Pairing Command (run once in Terminal on MacBook):');
    console.log('    bash ./sync-homebridge.command --pair "' + tok + '"');
  }
  console.log('==================================================================');
})().catch(err => {
  console.error('Sync command error:', err.message || err);
  process.exit(1);
});
'@

$tmpCjs = Join-Path ([IO.Path]::GetTempPath()) ("hb-sync-cli-" + [guid]::NewGuid().ToString('N') + '.cjs')
try {
  [IO.File]::WriteAllText($tmpCjs, $runnerSource, (New-Object System.Text.UTF8Encoding($false)))
  & $nodeExe $tmpCjs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Remove-Item -LiteralPath $tmpCjs -Force -ErrorAction SilentlyContinue
  Remove-Item Env:\HB_SYNC_STORAGE, Env:\HB_PAIR_TOKEN, Env:\HB_PEER_IP, Env:\HB_SHOW_TOKEN -ErrorAction SilentlyContinue
}
