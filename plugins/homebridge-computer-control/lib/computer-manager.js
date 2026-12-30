'use strict';

const { execFileSync } = require('node:child_process');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SKIP_IFACE_PREFIX = /^(?:loopback|lo|vethernet|virtualbox|vmware|vmnet|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const SKIP_IFACE_SUB = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth|tailscale|wireguard|zerotier/i;
const PROBE_PORTS = [51825, 51826, 135, 445, 5000, 7000, 22];

function normalizeMac(raw) {
  const hex = String(raw || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  return hex.length === 12 && hex !== '000000000000' ? hex.match(/.{2}/g).join(':') : '';
}

function isValidLanIpv4(ip) {
  const s = String(ip || '').trim();
  if (!net.isIPv4(s)) return false;
  if (s === '192.168.56.1' || s.startsWith('127.') || s.startsWith('169.254.')) return false;
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(s);
}

function detectLocalNetworkIdentity(networkInterfaces = os.networkInterfaces()) {
  for (const [rawName, entries] of Object.entries(networkInterfaces || {})) {
    const name = rawName.trim();
    if (!name || SKIP_IFACE_PREFIX.test(name) || SKIP_IFACE_SUB.test(name)) continue;
    for (const entry of entries || []) {
      const fam = entry?.family === 'IPv4' || entry?.family === 4;
      if (fam && !entry.internal && isValidLanIpv4(entry.address)) {
        const netmask = entry.netmask || '255.255.255.0';
        const ipParts = entry.address.split('.').map(Number);
        const maskParts = net.isIPv4(netmask) ? netmask.split('.').map(Number) : [255, 255, 255, 0];
        const bcast = ipParts.map((octet, idx) => (octet | (~maskParts[idx] & 0xff))).join('.');
        return {
          interfaceName: name,
          ip: entry.address,
          mac: normalizeMac(entry.mac),
          broadcast: bcast
        };
      }
    }
  }
  return null;
}

function buildWakeOnLanPacket(macAddress) {
  const norm = normalizeMac(macAddress);
  if (!norm) throw new Error('A valid 6-byte MAC address is required for Wake-on-LAN.');
  const macBytes = Buffer.from(norm.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

function sendWakeOnLan(macAddress, broadcastIp = '255.255.255.255') {
  const packet = buildWakeOnLanPacket(macAddress);
  const targets = Array.from(new Set(['255.255.255.255', broadcastIp].filter(ip => net.isIPv4(ip))));
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', err => {
      try { sock.close(); } catch {}
      reject(err);
    });
    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch {}
      const sends = [];
      for (const target of targets) {
        for (const port of [9, 7]) {
          sends.push(new Promise(res => {
            sock.send(packet, 0, packet.length, port, target, () => res());
          }));
        }
      }
      Promise.all(sends).finally(() => {
        try { sock.close(); } catch {}
        resolve(true);
      });
    });
  });
}

function probeHostPort(ip, port, timeoutMs = 750) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    let settled = false;
    const finish = alive => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(alive);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', err => {
      // ECONNREFUSED proves the remote OS TCP stack actively answered on the LAN!
      finish(err && err.code === 'ECONNREFUSED');
    });
    try {
      sock.connect(port, ip);
    } catch {
      finish(false);
    }
  });
}

async function probeHostOnline(ip, timeoutMs = 750) {
  if (!isValidLanIpv4(ip)) return false;
  const checks = await Promise.all(PROBE_PORTS.map(port => probeHostPort(ip, port, timeoutMs)));
  return checks.some(Boolean);
}

function lookupArpMac(ip, platform = process.platform, execFn = execFileSync) {
  if (!isValidLanIpv4(ip)) return '';
  try {
    if (platform === 'win32') {
      const out = execFn('arp.exe', ['-a', ip], { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = String(out || '').match(/([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})/);
      return m ? normalizeMac(m[1]) : '';
    }
    const out = execFn('arp', ['-n', ip], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = String(out || '').match(/([0-9a-fA-F]{1,2}(?::[0-9a-fA-F]{1,2}){5})/);
    if (!m) return '';
    return normalizeMac(m[1].split(':').map(x => x.padStart(2, '0')).join(':'));
  } catch {
    return '';
  }
}

function triggerLocalOffAction(action = 'lock', platform = process.platform, execFn = execFileSync) {
  if (action === 'none') return false;
  if (platform === 'darwin') {
    const arg = action === 'sleep' ? 'sleepnow' : 'displaysleepnow';
    execFn('/usr/bin/pmset', [arg], { timeout: 4000, stdio: 'ignore' });
    return true;
  }
  if (platform === 'win32') {
    const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
    const args = action === 'sleep'
      ? ['powrprof.dll,SetSuspendState', '0,1,0']
      : ['user32.dll,LockWorkStation'];
    execFn(sys32, args, { timeout: 4000, windowsHide: true, stdio: 'ignore' });
    return true;
  }
  return false;
}

class ComputerManager {
  constructor({
    storageDir,
    persistDir,
    config = {},
    platform = process.platform,
    probeFn = probeHostOnline,
    wolFn = sendWakeOnLan,
    arpFn = lookupArpMac,
    offActionFn = triggerLocalOffAction,
    netFn = () => os.networkInterfaces(),
    log = console
  }) {
    this.storageDir = storageDir;
    this.persistDir = persistDir;
    this.stateFile = path.join(persistDir, 'computers.json');
    this.platform = platform;
    this.probeFn = probeFn;
    this.wolFn = wolFn;
    this.arpFn = arpFn;
    this.offActionFn = offActionFn;
    this.netFn = netFn;
    this.log = log;
    this.offAction = ['lock', 'sleep', 'none'].includes(config.offAction) ? config.offAction : 'lock';

    this.computers = {
      macbook: {
        id: 'macbook',
        role: 'macbook',
        name: String(config.macbookName || 'MacBook Pro').trim() || 'MacBook Pro',
        model: 'MacBook Pro',
        manufacturer: 'Apple Inc.',
        ip: isValidLanIpv4(config.macbookIp) ? String(config.macbookIp).trim() : '',
        mac: normalizeMac(config.macbookMac),
        hostname: '',
        online: platform === 'darwin',
        isLocalHost: platform === 'darwin',
        lastSeenAt: null
      },
      windows: {
        id: 'windows',
        role: 'windows',
        name: String(config.windowsName || 'Windows PC').trim() || 'Windows PC',
        model: 'Windows PC',
        manufacturer: 'Microsoft Windows',
        ip: isValidLanIpv4(config.windowsIp) ? String(config.windowsIp).trim() : '',
        mac: normalizeMac(config.windowsMac),
        hostname: '',
        online: platform === 'win32',
        isLocalHost: platform === 'win32',
        lastSeenAt: null
      }
    };
    this._configOverrides = {
      macbookIp: isValidLanIpv4(config.macbookIp) ? String(config.macbookIp).trim() : '',
      macbookMac: normalizeMac(config.macbookMac),
      windowsIp: isValidLanIpv4(config.windowsIp) ? String(config.windowsIp).trim() : '',
      windowsMac: normalizeMac(config.windowsMac)
    };
    this._loadPersisted();
  }

  _readJsonSafe(fp) {
    try {
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
      }
    } catch {}
    return null;
  }

  _loadPersisted() {
    const saved = this._readJsonSafe(this.stateFile);
    if (saved) {
      for (const key of ['macbook', 'windows']) {
        const item = saved[key];
        if (!item || typeof item !== 'object') continue;
        if (!this._configOverrides[`${key}Ip`] && isValidLanIpv4(item.ip)) {
          this.computers[key].ip = String(item.ip).trim();
        }
        if (!this._configOverrides[`${key}Mac`] && normalizeMac(item.mac)) {
          this.computers[key].mac = normalizeMac(item.mac);
        }
        if (typeof item.hostname === 'string' && item.hostname) {
          this.computers[key].hostname = item.hostname;
        }
        if (typeof item.lastSeenAt === 'string' && item.lastSeenAt) {
          this.computers[key].lastSeenAt = item.lastSeenAt;
        }
      }
    }
    this._hydrateFromHomebridgeHints();
  }

  _hydrateFromHomebridgeHints() {
    if (!this.storageDir) return;
    const valve = this._readJsonSafe(path.join(this.storageDir, 'macbook-valve.json'));
    if (valve && isValidLanIpv4(valve.lastKnownMacIp) && !this._configOverrides.macbookIp) {
      this.computers.macbook.ip = String(valve.lastKnownMacIp).trim();
      if (typeof valve.lastSeenAt === 'string' && !this.computers.macbook.lastSeenAt) {
        this.computers.macbook.lastSeenAt = valve.lastSeenAt;
      }
    }

    const syncState = this._readJsonSafe(path.join(this.storageDir, 'lan-sync-state.json'));
    if (syncState && isValidLanIpv4(syncState.lastPeerIp)) {
      const peerIp = String(syncState.lastPeerIp).trim();
      if (this.platform === 'win32' && !this.computers.macbook.ip && peerIp !== this.computers.windows.ip) {
        this.computers.macbook.ip = peerIp;
      } else if (this.platform === 'darwin' && !this.computers.windows.ip && peerIp !== this.computers.macbook.ip) {
        this.computers.windows.ip = peerIp;
      }
    }
  }

  savePersisted() {
    try {
      fs.mkdirSync(this.persistDir, { recursive: true, mode: 0o700 });
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        macbook: {
          ip: this.computers.macbook.ip || '',
          mac: this.computers.macbook.mac || '',
          hostname: this.computers.macbook.hostname || '',
          lastSeenAt: this.computers.macbook.lastSeenAt || null
        },
        windows: {
          ip: this.computers.windows.ip || '',
          mac: this.computers.windows.mac || '',
          hostname: this.computers.windows.hostname || '',
          lastSeenAt: this.computers.windows.lastSeenAt || null
        }
      };
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch {}
  }

  updateComputerDetails(id, { name, ip, mac, offAction }) {
    if (offAction && ['lock', 'sleep', 'none'].includes(offAction)) {
      this.offAction = offAction;
    }
    const target = this.computers[id];
    if (!target) throw new Error(`Unknown computer id: ${id}`);
    if (name !== undefined && String(name).trim()) {
      target.name = String(name).trim();
    }
    if (ip !== undefined) {
      const trimmedIp = String(ip).trim();
      if (trimmedIp && !isValidLanIpv4(trimmedIp)) {
        throw new Error('Enter a valid private LAN IPv4 address (e.g. 192.168.10.20).');
      }
      target.ip = trimmedIp;
      this._configOverrides[`${id}Ip`] = trimmedIp;
    }
    if (mac !== undefined) {
      const trimmedMac = String(mac).trim();
      const norm = trimmedMac ? normalizeMac(trimmedMac) : '';
      if (trimmedMac && !norm) {
        throw new Error('Enter a valid 6-byte MAC address (e.g. AA:BB:CC:DD:EE:FF).');
      }
      target.mac = norm;
      this._configOverrides[`${id}Mac`] = norm;
    }
    this.savePersisted();
    return target;
  }

  async refreshStates() {
    this._loadPersisted();
    const localNet = detectLocalNetworkIdentity(this.netFn());
    const nowIso = new Date().toISOString();
    let dirty = false;

    const localKey = this.platform === 'darwin' ? 'macbook' : (this.platform === 'win32' ? 'windows' : null);
    if (localKey) {
      const selfComp = this.computers[localKey];
      selfComp.isLocalHost = true;
      selfComp.online = true;
      selfComp.lastSeenAt = nowIso;
      const host = os.hostname();
      if (host && selfComp.hostname !== host) {
        selfComp.hostname = host;
        dirty = true;
      }
      if (localNet?.ip && !this._configOverrides[`${localKey}Ip`] && selfComp.ip !== localNet.ip) {
        selfComp.ip = localNet.ip;
        dirty = true;
      }
      if (localNet?.mac && !this._configOverrides[`${localKey}Mac`] && selfComp.mac !== localNet.mac) {
        selfComp.mac = localNet.mac;
        dirty = true;
      }
    }

    for (const key of ['macbook', 'windows']) {
      if (key === localKey) continue;
      const comp = this.computers[key];
      comp.isLocalHost = false;
      if (comp.ip) {
        const alive = await this.probeFn(comp.ip);
        comp.online = Boolean(alive);
        if (alive) {
          comp.lastSeenAt = nowIso;
        }
        if (!comp.mac) {
          const learnedMac = this.arpFn(comp.ip, this.platform);
          if (learnedMac) {
            comp.mac = learnedMac;
            dirty = true;
          }
        }
      } else {
        comp.online = false;
      }
    }

    if (dirty) {
      this.savePersisted();
    }
    return this.listComputers();
  }

  listComputers() {
    return [this.computers.macbook, this.computers.windows];
  }

  async setDesiredPowerState(id, turnOn) {
    const comp = this.computers[id];
    if (!comp) throw new Error(`Unknown computer: ${id}`);

    if (turnOn) {
      if (comp.online) return { changed: false, online: true };
      if (!comp.mac) {
        this.log.warn?.(`[Computers] Cannot Wake-on-LAN "${comp.name}" yet — MAC address not discovered. Wake it once on Wi-Fi or set its MAC at http://localhost:48004/pair.`);
        return { changed: false, online: false };
      }
      const localNet = detectLocalNetworkIdentity(this.netFn());
      await this.wolFn(comp.mac, localNet?.broadcast || '255.255.255.255');
      this.log.info?.(`[Computers] Sent Wake-on-LAN magic packet to "${comp.name}" (${comp.mac}).`);
      return { changed: true, online: true };
    }

    if (comp.isLocalHost && this.offAction !== 'none') {
      this.log.info?.(`[Computers] Executing local OFF action (${this.offAction}) on "${comp.name}".`);
      this.offActionFn(this.offAction, this.platform);
      return { changed: true, online: this.offAction === 'lock' };
    }

    return { changed: false, online: comp.online };
  }
}

module.exports = {
  ComputerManager,
  buildWakeOnLanPacket,
  detectLocalNetworkIdentity,
  isValidLanIpv4,
  lookupArpMac,
  normalizeMac,
  probeHostOnline,
  sendWakeOnLan,
  triggerLocalOffAction
};
