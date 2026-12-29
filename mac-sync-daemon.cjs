'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const storageDir = process.argv[2] || process.env.UIX_STORAGE_PATH || path.join(os.homedir(), '.homebridge');
const syncLogFile = path.join(storageDir, 'lan-sync.log');
const { LanSyncNode } = require(path.join(storageDir, 'lan-sync.cjs'));

function logSync(msg) {
  const line = `[${new Date().toISOString()}] [Mac-LAN-Sync] ${msg}\n`;
  try {
    if (fs.existsSync(syncLogFile) && fs.statSync(syncLogFile).size > 512 * 1024) {
      const tail = fs.readFileSync(syncLogFile, 'utf8').slice(-128 * 1024);
      fs.writeFileSync(syncLogFile, tail, { encoding: 'utf8', mode: 0o600 });
    }
    fs.appendFileSync(syncLogFile, line, { encoding: 'utf8', mode: 0o600 });
  } catch {}
  process.stdout.write(line);
}

let restartTimer = null;
function scheduleMacHomebridgeReload(changedPaths) {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    try {
      logSync(`Reloading macOS Homebridge service to apply ${changedPaths.length} synced change(s) from Windows...`);
      // Terminating user-owned hb-service triggers launchd KeepAlive=true to cleanly restart Homebridge & all Child Bridges
      execFileSync('/usr/bin/pkill', ['-TERM', '-u', String(process.getuid?.() ?? ''), '-f', 'hb-service.*run'], {
        stdio: 'ignore',
        timeout: 5000
      });
    } catch {}
  }, 1200);
  if (typeof restartTimer.unref === 'function') restartTimer.unref();
}

const node = new LanSyncNode({
  storageDir,
  role: 'macbook',
  logger: logSync,
  onAppliedChanges: async (changedPaths) => {
    scheduleMacHomebridgeReload(changedPaths);
  }
});

function shutdown() {
  node.stop().finally(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

node.start().then(() => {
  logSync(`Encrypted LAN Sync active on port ${node.syncPort} (UI: http://localhost:${node.portalPort}/pair, key #${node.keyFingerprint})`);
  void node.syncWithPeer();
}).catch(err => {
  logSync(`Fatal LAN Sync startup error: ${err?.message || err}`);
  process.exit(1);
});
