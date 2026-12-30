'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const PROTOCOL_ID = 'hb-lan-sync-v1';
const TOKEN_PREFIX = 'HBSYNC1-';
const DEFAULT_SYNC_PORT = 51825;
const DEFAULT_PORTAL_PORT = 48002;
const DISCOVERY_MAGIC = 'HBLANSYNC1';
const MAX_HANDSHAKE_BYTES = 8 * 1024;
const MAX_EXCHANGE_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CLOCK_SKEW_MS = 120 * 1000;
const SESSION_TTL_MS = 30 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_FAILED_AUTH_PER_WINDOW = 5;
const WATCH_DEBOUNCE_MS = 2500;

const SKIP_IFACE_PREFIX = /^(?:loopback|lo|vethernet|virtualbox|vmware|vmnet|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const SKIP_IFACE_SUB = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth|tailscale|wireguard|zerotier/i;

const FORBIDDEN_EXT_RE = /\.(?:js|cjs|mjs|ts|tsx|jsx|ps1|psm1|psd1|cmd|bat|vbs|vbe|wsf|wsh|sh|bash|zsh|command|py|pyc|rb|pl|php|exe|dll|msi|com|scr|pif|node|dylib|so|app|pkg|dmg|jar|lnk|plist|tar|gz|zip|7z)$/i;
const ALLOWED_PLUGIN_PERSIST_RE = /^plugin-persist\/([A-Za-z0-9._@-]{1,80})\/([A-Za-z0-9._ -]{1,140})$/;
const ALLOWED_PERSIST_ACC_RE = /^persist\/AccessoryInfo\.([0-9A-F]{12})\.json$/;
const ALLOWED_PERSIST_ID_RE = /^persist\/IdentifierCache\.([0-9A-F]{12})\.json$/;
const ALLOWED_CACHED_ACC_RE = /^accessories\/cachedAccessories(?:\.([0-9A-F]{12}))?$/;
const ALLOWED_ROOT_SONY_RE = /^(?:sonycookie_[A-Za-z0-9._ -]{1,100}(?:\.meta\.json)?|selected-channels-[A-Za-z0-9._ -]{1,100}\.json|sonytv-(?:fullscan|capabilities)-[A-Za-z0-9._ -]{1,100}\.json)$/;

function normalizeIp(addr) {
  const raw = String(addr || '').trim();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function isLoopbackAddress(addr) {
  const a = normalizeIp(addr);
  return a === '127.0.0.1' || a === '::1';
}

function isLoopbackHostHeader(hostHeader, port) {
  if (!hostHeader) return false;
  const h = String(hostHeader).trim().toLowerCase();
  return (
    h === `localhost:${port}` ||
    h === `127.0.0.1:${port}` ||
    h === `[::1]:${port}` ||
    h === 'localhost' ||
    h === '127.0.0.1'
  );
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader) return true;
  const o = String(originHeader).trim().toLowerCase();
  return (
    o === `http://localhost:${port}` ||
    o === `http://127.0.0.1:${port}` ||
    o === `http://[::1]:${port}`
  );
}

function isPrivateLanIpv4(ip) {
  if (!net.isIPv4(ip)) return false;
  if (ip === '192.168.56.1' || ip.startsWith('169.254.') || ip.startsWith('127.')) return false;
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
}

function getPhysicalLanInterfaces(networkInterfaces = os.networkInterfaces()) {
  const localIps = new Set(['127.0.0.1', '0.0.0.0', '::1']);
  const physical = [];
  for (const [rawName, addrs] of Object.entries(networkInterfaces || {})) {
    const name = rawName.trim();
    for (const a of addrs || []) {
      if (a && a.address) localIps.add(normalizeIp(a.address));
    }
    if (!name || SKIP_IFACE_PREFIX.test(name) || SKIP_IFACE_SUB.test(name)) continue;
    for (const a of addrs || []) {
      const fam = a?.family === 'IPv4' || a?.family === 4;
      if (fam && !a.internal && isPrivateLanIpv4(a.address)) {
        const netmask = a.netmask || '255.255.255.0';
        physical.push({ name, address: a.address, netmask });
        break;
      }
    }
  }
  return { localIps, physical };
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function isSamePhysicalSubnet(remoteIp, physicalList, allowLoopbackForTest = false) {
  const ip = normalizeIp(remoteIp);
  if (allowLoopbackForTest && isLoopbackAddress(ip)) return true;
  if (!isPrivateLanIpv4(ip)) return false;
  if (!Array.isArray(physicalList) || physicalList.length === 0) return false;
  const remInt = ipv4ToInt(ip);
  for (const iface of physicalList) {
    if (!net.isIPv4(iface.address)) continue;
    const maskInt = net.isIPv4(iface.netmask) ? ipv4ToInt(iface.netmask) : 0xffffff00;
    if ((remInt & maskInt) === (ipv4ToInt(iface.address) & maskInt)) {
      return true;
    }
  }
  return false;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function computeKeyFingerprint(keyBuf) {
  return crypto.createHash('sha256').update('hb-lan-sync-fp-v1:').update(keyBuf).digest('hex').slice(0, 8).toUpperCase();
}

function formatSyncToken(keyBuf) {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error('Sync key must be 32 bytes.');
  }
  const csum = crypto.createHash('sha256').update('hb-token-csum:').update(keyBuf).digest().subarray(0, 4);
  return TOKEN_PREFIX + Buffer.concat([keyBuf, csum]).toString('base64url');
}

function parseSyncToken(tokenStr) {
  const trimmed = String(tokenStr || '').trim();
  if (!trimmed.startsWith(TOKEN_PREFIX)) {
    throw new Error('Invalid sync token prefix (expected HBSYNC1-...).');
  }
  const body = trimmed.slice(TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{44,56}$/.test(body)) {
    throw new Error('Invalid sync token format.');
  }
  const raw = Buffer.from(body, 'base64url');
  if (raw.length !== 36) {
    throw new Error('Invalid sync token length.');
  }
  const keyBuf = raw.subarray(0, 32);
  const givenCsum = raw.subarray(32, 36);
  const expectedCsum = crypto.createHash('sha256').update('hb-token-csum:').update(keyBuf).digest().subarray(0, 4);
  if (!crypto.timingSafeEqual(givenCsum, expectedCsum)) {
    throw new Error('Sync token checksum mismatch (check for typos or truncation).');
  }
  return keyBuf;
}

function hkdfDerive(ikm, salt, info, len = 32) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), len));
}

function aesGcmEncryptJson(keyBuf, obj, aadStr) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  if (aadStr) cipher.setAAD(Buffer.from(aadStr, 'utf8'));
  const pt = Buffer.from(JSON.stringify(obj), 'utf8');
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64')
  };
}

function aesGcmDecryptJson(keyBuf, env, aadStr) {
  if (!env || typeof env !== 'object') throw new Error('Malformed encrypted envelope.');
  const iv = Buffer.from(String(env.iv || ''), 'base64');
  const tag = Buffer.from(String(env.tag || ''), 'base64');
  const ct = Buffer.from(String(env.ct || ''), 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid AES-GCM IV or authentication tag length.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  if (aadStr) decipher.setAAD(Buffer.from(aadStr, 'utf8'));
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

function isAllowedSyncRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 220) return false;
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  if (FORBIDDEN_EXT_RE.test(relPath)) return false;
  if (relPath === 'config.json' || relPath === '.uix-dashboard.json') return true;
  if (ALLOWED_PERSIST_ACC_RE.test(relPath) || ALLOWED_PERSIST_ID_RE.test(relPath)) return true;
  if (ALLOWED_CACHED_ACC_RE.test(relPath)) return true;
  if (ALLOWED_ROOT_SONY_RE.test(relPath)) return true;
  const m = relPath.match(ALLOWED_PLUGIN_PERSIST_RE);
  if (m) {
    const filePart = m[2];
    if (filePart.startsWith('.')) return false;
    return true;
  }
  return false;
}

function atomicWriteBuffer(targetPath, buf, mode = 0o600) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${targetPath}`);
    }
  } catch (err) {
    if (err.message.includes('Refusing to overwrite symlink')) throw err;
  }
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buf, { mode });
    fs.renameSync(tmp, targetPath);
    try { fs.chmodSync(targetPath, mode); } catch {}
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

function hashObject(val) {
  return sha256Hex(canonicalJson(val));
}

function normalizeMac(mac) {
  const hex = String(mac || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  return hex.length === 12 ? hex.match(/.{2}/g).join(':') : '';
}

function bridgeHexFromObj(item) {
  const u = item?._bridge?.username;
  return String(u || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
}

function getDysonDeviceSerial(dev) {
  if (!dev || typeof dev !== 'object') return '';
  if (dev.serialNumber && typeof dev.serialNumber === 'string') return dev.serialNumber.trim();
  if (dev.credentials && typeof dev.credentials === 'string') {
    try {
      const parsed = JSON.parse(Buffer.from(dev.credentials.trim(), 'base64').toString('utf8'));
      return String(parsed.serialNumber || parsed.Serial || '').trim();
    } catch {}
  }
  return String(dev.name || '').trim();
}

function getTvIdentityKey(tv) {
  if (!tv || typeof tv !== 'object') return '';
  const mac = normalizeMac(tv.mac);
  if (mac) return `mac:${mac}`;
  if (tv.ip) return `ip:${String(tv.ip).trim()}`;
  return `name:${String(tv.name || '').trim().toLowerCase()}`;
}

function getPlatformKey(p) {
  if (!p || typeof p !== 'object') return '';
  const plat = String(p.platform || '').trim();
  if (!plat) return '';
  const singletons = new Set([
    'config',
    'Alarmdotcom',
    'QolsysPanel',
    'BraviaPlatform',
    'BraviaOSPlatform',
    'DysonPureCoolPlatform',
    'WhirlpoolLaundryPlatform',
    'PelotonBikePlatform',
    'ComputerControlPlatform'
  ]);
  if (singletons.has(plat)) return `plat:${plat}`;
  return `plat:${plat}:${String(p.name || '').trim().toLowerCase()}`;
}

function getAccessoryKey(a) {
  if (!a || typeof a !== 'object') return '';
  return `acc:${String(a.accessory || '').trim()}:${String(a.name || '').trim().toLowerCase()}`;
}

function stripLocalOnlyFieldsForComparison(p) {
  if (!p || typeof p !== 'object') return p;
  const clone = JSON.parse(JSON.stringify(p));
  if (clone.platform === 'config') {
    delete clone.host;
  }
  return clone;
}

function scorePlatformCompleteness(p, pairedBridgeHexSet) {
  if (!p || typeof p !== 'object') return 0;
  let score = 1;
  const hex = bridgeHexFromObj(p);
  if (hex && pairedBridgeHexSet && pairedBridgeHexSet.has(hex)) score += 50;
  if (p.platform === 'DysonPureCoolPlatform' && Array.isArray(p.devices)) {
    score += p.devices.length * 20;
  }
  if ((p.platform === 'BraviaPlatform' || p.platform === 'BraviaOSPlatform') && Array.isArray(p.tvs)) {
    score += p.tvs.length * 10;
    for (const tv of p.tvs) {
      if (tv?.functionsAccessory) score += 5;
      if (tv?.muteSwitch) score += 3;
      if (tv?.volumeAccessory) score += 2;
    }
  }
  if (p.platform === 'Alarmdotcom') {
    if (p.username) score += 10;
    if (p.password) score += 10;
    if (p.mfaCookie) score += 15;
  }
  return score;
}

function chooseWinningBridge(localPlat, remotePlat, localRole, pairedBridgeHexSet) {
  const lb = localPlat?._bridge;
  const rb = remotePlat?._bridge;
  if (!lb && !rb) return undefined;
  if (lb && !rb) return JSON.parse(JSON.stringify(lb));
  if (!lb && rb) return JSON.parse(JSON.stringify(rb));
  const lHex = bridgeHexFromObj(localPlat);
  const rHex = bridgeHexFromObj(remotePlat);
  if (lHex === rHex) return JSON.parse(JSON.stringify(localRole === 'macbook' ? lb : rb));
  const lPaired = Boolean(lHex && pairedBridgeHexSet?.has(lHex));
  const rPaired = Boolean(rHex && pairedBridgeHexSet?.has(rHex));
  if (lPaired && !rPaired) return JSON.parse(JSON.stringify(lb));
  if (rPaired && !lPaired) return JSON.parse(JSON.stringify(rb));
  const lScore = scorePlatformCompleteness(localPlat, pairedBridgeHexSet);
  const rScore = scorePlatformCompleteness(remotePlat, pairedBridgeHexSet);
  if (rScore > lScore) return JSON.parse(JSON.stringify(rb));
  if (lScore > rScore) return JSON.parse(JSON.stringify(lb));
  return JSON.parse(JSON.stringify(localRole === 'macbook' ? lb : rb));
}

function mergeDysonPlatforms(localPlat, remotePlat, { localRev, remoteRev, localRole, pairedBridgeHexSet, localItems, remoteItems, isInitialPairSync }) {
  const baseWinner = (!isInitialPairSync && remoteRev > localRev) || (isInitialPairSync && scorePlatformCompleteness(remotePlat, pairedBridgeHexSet) > scorePlatformCompleteness(localPlat, pairedBridgeHexSet))
    ? remotePlat
    : localPlat;
  const merged = JSON.parse(JSON.stringify(baseWinner));
  const winningBridge = chooseWinningBridge(localPlat, remotePlat, localRole, pairedBridgeHexSet);
  if (winningBridge) merged._bridge = winningBridge;

  const lMap = new Map();
  for (const d of (Array.isArray(localPlat.devices) ? localPlat.devices : [])) {
    const k = getDysonDeviceSerial(d);
    if (k) lMap.set(k, d);
  }
  const rMap = new Map();
  for (const d of (Array.isArray(remotePlat.devices) ? remotePlat.devices : [])) {
    const k = getDysonDeviceSerial(d);
    if (k) rMap.set(k, d);
  }

  const allSerials = new Set([...lMap.keys(), ...rMap.keys()]);
  const outDevices = [];
  for (const serial of allSerials) {
    const ld = lMap.get(serial);
    const rd = rMap.get(serial);
    const subKey = `dyson:${serial}`;
    const lMeta = localItems?.[subKey];
    const rMeta = remoteItems?.[subKey];
    if (ld && rd) {
      const lDevRev = Number(lMeta?.updatedAt) || localRev || 0;
      const rDevRev = Number(rMeta?.updatedAt) || remoteRev || 0;
      const pick = rDevRev > lDevRev ? rd : ld;
      const fallback = pick === rd ? ld : rd;
      const combined = { ...JSON.parse(JSON.stringify(fallback)), ...JSON.parse(JSON.stringify(pick)) };
      if (!combined.ipAddress && fallback.ipAddress) combined.ipAddress = fallback.ipAddress;
      if (!combined.credentials && fallback.credentials) combined.credentials = fallback.credentials;
      outDevices.push(combined);
    } else if (ld && !rd) {
      const deletedRemotely = !isInitialPairSync && Boolean(rMeta?.deleted) && (Number(rMeta?.updatedAt) || 0) > (Number(lMeta?.updatedAt) || 0);
      if (!deletedRemotely) {
        outDevices.push(JSON.parse(JSON.stringify(ld)));
      }
    } else if (!ld && rd) {
      const deletedLocally = !isInitialPairSync && Boolean(lMeta?.deleted) && (Number(lMeta?.updatedAt) || 0) > (Number(rMeta?.updatedAt) || 0);
      if (!deletedLocally) {
        outDevices.push(JSON.parse(JSON.stringify(rd)));
      }
    }
  }
  merged.devices = outDevices;
  merged.credentialsGeneratorPort = merged.credentialsGeneratorPort || 48000;
  return merged;
}

function mergeBraviaPlatforms(localPlat, remotePlat, { localRev, remoteRev, localRole, pairedBridgeHexSet, localItems, remoteItems, isInitialPairSync }) {
  const baseWinner = (!isInitialPairSync && remoteRev > localRev) || (isInitialPairSync && scorePlatformCompleteness(remotePlat, pairedBridgeHexSet) > scorePlatformCompleteness(localPlat, pairedBridgeHexSet))
    ? remotePlat
    : localPlat;
  const merged = JSON.parse(JSON.stringify(baseWinner));
  const winningBridge = chooseWinningBridge(localPlat, remotePlat, localRole, pairedBridgeHexSet);
  if (winningBridge) merged._bridge = winningBridge;

  const lTvs = Array.isArray(localPlat.tvs) ? localPlat.tvs : [];
  const rTvs = Array.isArray(remotePlat.tvs) ? remotePlat.tvs : [];

  const findMatch = (tv, list) => {
    const mac = normalizeMac(tv.mac);
    return list.find(cand => {
      const cMac = normalizeMac(cand?.mac);
      if (mac && cMac) return mac === cMac;
      if (tv.ip && cand?.ip && tv.ip === cand.ip) return true;
      return String(tv.name || '').toLowerCase() === String(cand?.name || '').toLowerCase();
    });
  };

  const handledRemote = new Set();
  const outTvs = [];
  const boolFlags = ['functionsAccessory', 'muteSwitch', 'volumeAccessory', 'volumeUI', 'controlsAccessory', 'appsAccessory', 'recordingsAccessory'];

  for (const lTv of lTvs) {
    const rTv = findMatch(lTv, rTvs);
    const idKey = `tv:${getTvIdentityKey(lTv)}`;
    const lMeta = localItems?.[idKey];
    const rMeta = remoteItems?.[idKey];
    if (rTv) {
      handledRemote.add(rTv);
      const rKey = `tv:${getTvIdentityKey(rTv)}`;
      const rTvRev = Number(remoteItems?.[rKey]?.updatedAt || rMeta?.updatedAt) || remoteRev || 0;
      const lTvRev = Number(lMeta?.updatedAt) || localRev || 0;
      const newerIsRemote = isInitialPairSync
        ? (Boolean(rTv.functionsAccessory) && !lTv.functionsAccessory) || (rTvRev > lTvRev && !(lTv.functionsAccessory && !rTv.functionsAccessory))
        : rTvRev > lTvRev;
      const primary = newerIsRemote ? rTv : lTv;
      const secondary = newerIsRemote ? lTv : rTv;
      const tvOut = { ...JSON.parse(JSON.stringify(secondary)), ...JSON.parse(JSON.stringify(primary)) };
      if (isInitialPairSync) {
        for (const flag of boolFlags) {
          if (lTv[flag] === true || rTv[flag] === true) {
            tvOut[flag] = true;
          }
        }
        if ((lTv.volumeAccessory || rTv.volumeAccessory) && (lTv.volumeAccessoryType || rTv.volumeAccessoryType)) {
          tvOut.volumeAccessoryType = rTv.volumeAccessoryType || lTv.volumeAccessoryType;
        }
        if (Array.isArray(lTv.applications) && Array.isArray(rTv.applications)) {
          const seenApps = new Set();
          const apps = [];
          for (const a of [...rTv.applications, ...lTv.applications]) {
            const t = String(a?.title || '').trim();
            if (t && !seenApps.has(t.toLowerCase())) {
              seenApps.add(t.toLowerCase());
              apps.push({ ...a, title: t });
            }
          }
          tvOut.applications = apps;
        }
      }
      outTvs.push(tvOut);
    } else {
      const deletedRemotely = !isInitialPairSync && Boolean(rMeta?.deleted) && (Number(rMeta?.updatedAt) || 0) > (Number(lMeta?.updatedAt) || 0);
      if (!deletedRemotely) {
        outTvs.push(JSON.parse(JSON.stringify(lTv)));
      }
    }
  }

  const usedPorts = new Set(outTvs.map(t => Number(t?.serverPort)).filter(n => Number.isInteger(n) && n > 0));
  const nextPort = () => {
    let p = 8999;
    while (usedPorts.has(p)) p--;
    usedPorts.add(p);
    return p;
  };

  for (const rTv of rTvs) {
    if (handledRemote.has(rTv)) continue;
    const idKey = `tv:${getTvIdentityKey(rTv)}`;
    const lMeta = localItems?.[idKey];
    const rMeta = remoteItems?.[idKey];
    const deletedLocally = !isInitialPairSync && Boolean(lMeta?.deleted) && (Number(lMeta?.updatedAt) || 0) > (Number(rMeta?.updatedAt) || 0);
    if (!deletedLocally) {
      const clone = JSON.parse(JSON.stringify(rTv));
      if (!clone.serverPort || usedPorts.has(Number(clone.serverPort))) {
        clone.serverPort = nextPort();
      } else {
        usedPorts.add(Number(clone.serverPort));
      }
      outTvs.push(clone);
    }
  }

  merged.tvs = outTvs;
  return merged;
}

function mergeHomebridgeConfigs({
  localConfig,
  remoteConfig,
  localMeta = {},
  remoteMeta = {},
  localRole = 'windows',
  localAdapterName = '',
  pairedBridgeHexSet = new Set(),
  isInitialPairSync = false
}) {
  const lCfg = localConfig && typeof localConfig === 'object' ? localConfig : {};
  const rCfg = remoteConfig && typeof remoteConfig === 'object' ? remoteConfig : {};
  const lItems = localMeta.items || {};
  const rItems = remoteMeta.items || {};

  // 1. Bridge section: prefer paired bridge identity (or MacBook primary on tie), but ALWAYS adapt bind to local OS!
  const lBridgeHex = String(lCfg.bridge?.username || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  const rBridgeHex = String(rCfg.bridge?.username || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  const rBridgeWins =
    (rBridgeHex && pairedBridgeHexSet.has(rBridgeHex) && !pairedBridgeHexSet.has(lBridgeHex)) ||
    (!lCfg.bridge?.username && Boolean(rCfg.bridge?.username)) ||
    (localRole !== 'macbook' && rCfg.bridge?.username && (!lBridgeHex || !pairedBridgeHexSet.has(lBridgeHex)));

  const chosenBridge = rBridgeWins ? (rCfg.bridge || {}) : (lCfg.bridge || rCfg.bridge || {});
  const mergedBridge = {
    ...(lCfg.bridge || {}),
    ...JSON.parse(JSON.stringify(chosenBridge)),
    advertiser: 'ciao'
  };
  if (localRole === 'windows') {
    if (localAdapterName) {
      mergedBridge.bind = ['0.0.0.0', localAdapterName];
    } else if (Array.isArray(lCfg.bridge?.bind) && lCfg.bridge.bind.length) {
      mergedBridge.bind = [...lCfg.bridge.bind];
    }
  } else {
    if (localAdapterName) {
      mergedBridge.bind = [localAdapterName];
    } else if (Array.isArray(lCfg.bridge?.bind) && lCfg.bridge.bind.length) {
      mergedBridge.bind = [...lCfg.bridge.bind];
    } else {
      delete mergedBridge.bind;
    }
  }

  // 2. Platforms smart merge
  const lPlats = Array.isArray(lCfg.platforms) ? lCfg.platforms : [];
  const rPlats = Array.isArray(rCfg.platforms) ? rCfg.platforms : [];
  const lMap = new Map();
  const rMap = new Map();
  const orderedKeys = [];

  for (const p of lPlats) {
    const k = getPlatformKey(p);
    if (!k) continue;
    lMap.set(k, p);
    if (!orderedKeys.includes(k)) orderedKeys.push(k);
  }
  for (const p of rPlats) {
    const k = getPlatformKey(p);
    if (!k) continue;
    rMap.set(k, p);
    if (!orderedKeys.includes(k)) orderedKeys.push(k);
  }

  const mergedPlatforms = [];
  for (const key of orderedKeys) {
    const lp = lMap.get(key);
    const rp = rMap.get(key);
    const lEntry = lItems[key] || {};
    const rEntry = rItems[key] || {};
    const lRev = Number(lEntry.updatedAt) || 0;
    const rRev = Number(rEntry.updatedAt) || 0;

    if (key === 'plat:config') {
      const baseUi = lp || rp || { name: 'Config', port: 8581, platform: 'config' };
      mergedPlatforms.push({
        ...(rp ? JSON.parse(JSON.stringify(rp)) : {}),
        ...(lp ? JSON.parse(JSON.stringify(lp)) : {}),
        name: baseUi.name || 'Config',
        port: Number(baseUi.port) || 8581,
        platform: 'config',
        host: '127.0.0.1',
        auth: 'form'
      });
      continue;
    }

    if (lp && rp) {
      if (lp.platform === 'DysonPureCoolPlatform') {
        mergedPlatforms.push(mergeDysonPlatforms(lp, rp, {
          localRev: lRev,
          remoteRev: rRev,
          localRole,
          pairedBridgeHexSet,
          localItems: lItems,
          remoteItems: rItems,
          isInitialPairSync
        }));
      } else if (lp.platform === 'BraviaPlatform' || lp.platform === 'BraviaOSPlatform') {
        mergedPlatforms.push(mergeBraviaPlatforms(lp, rp, {
          localRev: lRev,
          remoteRev: rRev,
          localRole,
          pairedBridgeHexSet,
          localItems: lItems,
          remoteItems: rItems,
          isInitialPairSync
        }));
      } else {
        const lScore = scorePlatformCompleteness(lp, pairedBridgeHexSet);
        const rScore = scorePlatformCompleteness(rp, pairedBridgeHexSet);
        let winner;
        if (isInitialPairSync) {
          if (rScore !== lScore) winner = rScore > lScore ? rp : lp;
          else winner = localRole === 'macbook' ? lp : rp;
        } else if (rRev !== lRev) {
          winner = rRev > lRev ? rp : lp;
        } else {
          winner = rScore > lScore ? rp : lp;
        }
        const clone = JSON.parse(JSON.stringify(winner));
        const winBridge = chooseWinningBridge(lp, rp, localRole, pairedBridgeHexSet);
        if (winBridge) clone._bridge = winBridge;
        mergedPlatforms.push(clone);
      }
    } else if (lp && !rp) {
      const deletedRemotely = !isInitialPairSync && Boolean(rEntry.deleted) && rRev > lRev;
      if (!deletedRemotely) {
        mergedPlatforms.push(JSON.parse(JSON.stringify(lp)));
      }
    } else if (!lp && rp) {
      const deletedLocally = !isInitialPairSync && Boolean(lEntry.deleted) && lRev > rRev;
      if (!deletedLocally) {
        mergedPlatforms.push(JSON.parse(JSON.stringify(rp)));
      }
    }
  }

  // Ensure port uniqueness across Child Bridges so newly merged plugins never collide on a TCP port
  const usedBridgePorts = new Set([Number(mergedBridge.port) || 51826]);
  for (const p of mergedPlatforms) {
    if (p?._bridge?.port) {
      let bp = Number(p._bridge.port);
      while (usedBridgePorts.has(bp)) bp++;
      p._bridge.port = bp;
      usedBridgePorts.add(bp);
    }
  }

  // 3. Accessories array smart merge
  const lAccs = Array.isArray(lCfg.accessories) ? lCfg.accessories : [];
  const rAccs = Array.isArray(rCfg.accessories) ? rCfg.accessories : [];
  const lAccMap = new Map();
  const rAccMap = new Map();
  const accKeys = [];
  for (const a of lAccs) {
    const k = getAccessoryKey(a);
    if (!k) continue;
    lAccMap.set(k, a);
    if (!accKeys.includes(k)) accKeys.push(k);
  }
  for (const a of rAccs) {
    const k = getAccessoryKey(a);
    if (!k) continue;
    rAccMap.set(k, a);
    if (!accKeys.includes(k)) accKeys.push(k);
  }

  const mergedAccessories = [];
  for (const key of accKeys) {
    const la = lAccMap.get(key);
    const ra = rAccMap.get(key);
    const lEntry = lItems[key] || {};
    const rEntry = rItems[key] || {};
    const lRev = Number(lEntry.updatedAt) || 0;
    const rRev = Number(rEntry.updatedAt) || 0;
    if (la && ra) {
      mergedAccessories.push(JSON.parse(JSON.stringify(rRev > lRev ? ra : la)));
    } else if (la && !ra) {
      if (!(rEntry.deleted && rRev > lRev)) mergedAccessories.push(JSON.parse(JSON.stringify(la)));
    } else if (!la && ra) {
      if (!(lEntry.deleted && lRev > rRev)) mergedAccessories.push(JSON.parse(JSON.stringify(ra)));
    }
  }

  return {
    ...lCfg,
    bridge: mergedBridge,
    accessories: mergedAccessories,
    platforms: mergedPlatforms
  };
}

function parseAccessoryInfoMeta(buf) {
  try {
    const j = JSON.parse(buf.toString('utf8'));
    const pairedCount = j && j.pairedClients && typeof j.pairedClients === 'object'
      ? Object.keys(j.pairedClients).length
      : 0;
    return {
      valid: Boolean(j && typeof j === 'object'),
      pairedCount,
      configVersion: Number(j?.configVersion) || 0,
      displayName: String(j?.displayName || '')
    };
  } catch {
    return { valid: false, pairedCount: 0, configVersion: 0, displayName: '' };
  }
}

function parseWhirlpoolSessionSavedAt(buf) {
  try {
    const j = JSON.parse(buf.toString('utf8'));
    const ts = Date.parse(String(j?.savedAt || ''));
    return Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  }
}

class LanSyncNode {
  constructor(options = {}) {
    this.storageDir = options.storageDir || path.join(os.homedir(), '.homebridge');
    this.role = options.role || (process.platform === 'darwin' ? 'macbook' : 'windows');
    this.syncPort = options.syncPort !== undefined ? Number(options.syncPort) : DEFAULT_SYNC_PORT;
    this.portalPort = options.portalPort === null ? null : (options.portalPort !== undefined ? Number(options.portalPort) : DEFAULT_PORTAL_PORT);
    this.allowLoopbackPeers = Boolean(options.allowLoopbackPeers);
    this.enableWatcher = options.enableWatcher !== false;
    this.enableDiscovery = options.enableDiscovery !== false;
    this.logger = typeof options.logger === 'function' ? options.logger : () => {};
    this.onAppliedChanges = typeof options.onAppliedChanges === 'function' ? options.onAppliedChanges : null;
    this.networkInterfacesFn = options.networkInterfacesFn || (() => os.networkInterfaces());

    this.keyFile = path.join(this.storageDir, 'lan-sync-key.json');
    this.stateFile = path.join(this.storageDir, 'lan-sync-state.json');
    this.backupDir = path.join(this.storageDir, 'sync-backups');

    this.psk = this._loadOrCreateKey();
    this.keyFingerprint = computeKeyFingerprint(this.psk);
    this.nodeId = this._loadOrCreateNodeId();

    this.syncServer = null;
    this.portalServer = null;
    this.discoverySocket = null;
    this.watchers = [];
    this.watchDebounceTimer = null;
    this.periodicTimer = null;
    this.suppressWatcherUntil = 0;
    this.syncInFlight = false;

    this.usedNonces = new Map();
    this.sessions = new Map();
    this.failedAuthByIp = new Map();
    this.lastSyncSummary = {
      lastSyncAt: null,
      lastPeerIp: null,
      lastPeerRole: null,
      lastStatus: 'idle',
      lastError: null,
      appliedPaths: [],
      pushedPaths: []
    };
  }

  _loadOrCreateKey() {
    fs.mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.keyFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.keyFile, 'utf8'));
        if (parsed?.token) {
          return parseSyncToken(parsed.token);
        }
      } catch {}
    }
    const fresh = crypto.randomBytes(32);
    this._persistKey(fresh);
    return fresh;
  }

  _persistKey(keyBuf) {
    const token = formatSyncToken(keyBuf);
    const payload = {
      version: 1,
      fingerprint: computeKeyFingerprint(keyBuf),
      token,
      updatedAt: new Date().toISOString()
    };
    atomicWriteBuffer(this.keyFile, Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8'), 0o600);
  }

  getPairingToken() {
    return formatSyncToken(this.psk);
  }

  setPairingToken(tokenStr) {
    const nextKey = parseSyncToken(tokenStr);
    this.psk = nextKey;
    this.keyFingerprint = computeKeyFingerprint(nextKey);
    this.sessions.clear();
    this._persistKey(nextKey);
    this.logger(`Updated Encrypted LAN Sync key (fingerprint #${this.keyFingerprint}).`);
    return this.keyFingerprint;
  }

  rotatePairingKey() {
    const fresh = crypto.randomBytes(32);
    this.psk = fresh;
    this.keyFingerprint = computeKeyFingerprint(fresh);
    this.sessions.clear();
    this._persistKey(fresh);
    this.logger(`Rotated Encrypted LAN Sync key (new fingerprint #${this.keyFingerprint}).`);
    return this.getPairingToken();
  }

  _readSyncState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return { nodeId: '', lastPeerIp: null, items: {}, files: {} };
  }

  _writeSyncState(nextState) {
    atomicWriteBuffer(this.stateFile, Buffer.from(JSON.stringify(nextState, null, 2) + '\n', 'utf8'), 0o600);
  }

  _loadOrCreateNodeId() {
    const st = this._readSyncState();
    if (st.nodeId && typeof st.nodeId === 'string') return st.nodeId;
    const id = `${this.role}-${crypto.randomBytes(6).toString('hex')}`;
    st.nodeId = id;
    this._writeSyncState(st);
    return id;
  }

  _isRateLimited(ip) {
    const now = Date.now();
    const rec = this.failedAuthByIp.get(ip);
    if (!rec) return false;
    if (now - rec.windowStart > RATE_WINDOW_MS) {
      this.failedAuthByIp.delete(ip);
      return false;
    }
    return rec.count >= MAX_FAILED_AUTH_PER_WINDOW;
  }

  _recordAuthFailure(ip) {
    const now = Date.now();
    const rec = this.failedAuthByIp.get(ip);
    if (!rec || now - rec.windowStart > RATE_WINDOW_MS) {
      this.failedAuthByIp.set(ip, { count: 1, windowStart: now });
    } else {
      rec.count += 1;
    }
  }

  _pruneCaches() {
    const now = Date.now();
    for (const [nonce, exp] of this.usedNonces.entries()) {
      if (exp <= now) this.usedNonces.delete(nonce);
    }
    for (const [sid, sess] of this.sessions.entries()) {
      if (sess.expiresAt <= now) this.sessions.delete(sid);
    }
  }

  _collectLocalSnapshot() {
    const state = this._readSyncState();
    state.items = state.items || {};
    state.files = state.files || {};
    const now = Date.now();
    const files = {};
    const pairedBridgeHexSet = new Set();

    const addFileIfAllowed = (relPath, fullPath) => {
      if (!isAllowedSyncRelativePath(relPath)) return;
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        return;
      }
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) return;
      let buf;
      try {
        buf = fs.readFileSync(fullPath);
      } catch {
        return;
      }

      // Validate JSON structure for JSON/cachedAccessories files before ever syncing
      if (relPath.endsWith('.json') || ALLOWED_CACHED_ACC_RE.test(relPath)) {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          if (ALLOWED_CACHED_ACC_RE.test(relPath) && !Array.isArray(parsed)) return;
          if (!ALLOWED_CACHED_ACC_RE.test(relPath) && (!parsed || typeof parsed !== 'object')) return;
        } catch {
          return;
        }
      }

      const sha256 = sha256Hex(buf);
      const prev = state.files[relPath];
      const updatedAt = (!prev || prev.sha256 !== sha256)
        ? Math.max(Math.round(st.mtimeMs), (prev?.updatedAt || 0) + 1)
        : prev.updatedAt;

      state.files[relPath] = { sha256, updatedAt, deleted: false };

      const accMatch = relPath.match(ALLOWED_PERSIST_ACC_RE);
      let pairedCount = 0;
      let configVersion = 0;
      if (accMatch) {
        const meta = parseAccessoryInfoMeta(buf);
        if (!meta.valid) return;
        pairedCount = meta.pairedCount;
        configVersion = meta.configVersion;
        if (pairedCount > 0) pairedBridgeHexSet.add(accMatch[1]);
      }

      files[relPath] = {
        sha256,
        updatedAt,
        size: buf.length,
        pairedCount,
        configVersion,
        savedAtMs: /^plugin-persist\/homebridge-(?:whirlpool-laundry|peloton-bike)\/(?:session|adbkey)\.enc\.json$/.test(relPath)
          ? parseWhirlpoolSessionSavedAt(buf)
          : 0,
        dataB64: buf.toString('base64')
      };
    };

    // Root config & dashboard & optional root Sony files
    if (fs.existsSync(this.storageDir)) {
      for (const entry of fs.readdirSync(this.storageDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (entry.name === 'config.json' || entry.name === '.uix-dashboard.json' || ALLOWED_ROOT_SONY_RE.test(entry.name)) {
          addFileIfAllowed(entry.name, path.join(this.storageDir, entry.name));
        }
      }
    }

    // persist/
    const persistDir = path.join(this.storageDir, 'persist');
    if (fs.existsSync(persistDir) && !fs.lstatSync(persistDir).isSymbolicLink()) {
      for (const entry of fs.readdirSync(persistDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        addFileIfAllowed(`persist/${entry.name}`, path.join(persistDir, entry.name));
      }
    }

    // accessories/
    const accDir = path.join(this.storageDir, 'accessories');
    if (fs.existsSync(accDir) && !fs.lstatSync(accDir).isSymbolicLink()) {
      for (const entry of fs.readdirSync(accDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        addFileIfAllowed(`accessories/${entry.name}`, path.join(accDir, entry.name));
      }
    }

    // plugin-persist/<plugin>/<file>
    const ppDir = path.join(this.storageDir, 'plugin-persist');
    if (fs.existsSync(ppDir) && !fs.lstatSync(ppDir).isSymbolicLink()) {
      for (const sub of fs.readdirSync(ppDir, { withFileTypes: true })) {
        if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
        const subFull = path.join(ppDir, sub.name);
        for (const f of fs.readdirSync(subFull, { withFileTypes: true })) {
          if (!f.isFile() || f.isSymbolicLink()) continue;
          addFileIfAllowed(`plugin-persist/${sub.name}/${f.name}`, path.join(subFull, f.name));
        }
      }
    }

    // Mark deleted files in state tombstones
    for (const [relPath, prev] of Object.entries(state.files)) {
      if (relPath !== 'config.json' && !files[relPath] && !prev.deleted) {
        state.files[relPath] = { sha256: '', updatedAt: now, deleted: true };
      }
    }

    // Track per-platform / per-device revisions inside config.json
    let parsedConfig = null;
    if (files['config.json']) {
      try {
        parsedConfig = JSON.parse(Buffer.from(files['config.json'].dataB64, 'base64').toString('utf8'));
      } catch {}
    }

    const activeConfigKeys = new Set();
    if (parsedConfig && typeof parsedConfig === 'object') {
      for (const p of (Array.isArray(parsedConfig.platforms) ? parsedConfig.platforms : [])) {
        const k = getPlatformKey(p);
        if (!k) continue;
        activeConfigKeys.add(k);
        const h = hashObject(stripLocalOnlyFieldsForComparison(p));
        const prev = state.items[k];
        if (!prev) {
          state.items[k] = { hash: h, updatedAt: files['config.json'].updatedAt, deleted: false, explicitEdit: false };
        } else if (prev.hash !== h || prev.deleted) {
          state.items[k] = { hash: h, updatedAt: now, deleted: false, explicitEdit: true };
        }

        if (p.platform === 'DysonPureCoolPlatform' && Array.isArray(p.devices)) {
          for (const d of p.devices) {
            const serial = getDysonDeviceSerial(d);
            if (!serial) continue;
            const dk = `dyson:${serial}`;
            activeConfigKeys.add(dk);
            const dh = hashObject(d);
            const dp = state.items[dk];
            if (!dp || dp.hash !== dh || dp.deleted) {
              state.items[dk] = { hash: dh, rev: dp ? now : files['config.json'].updatedAt, updatedAt: dp ? now : files['config.json'].updatedAt, deleted: false };
            }
          }
        }

        if ((p.platform === 'BraviaPlatform' || p.platform === 'BraviaOSPlatform') && Array.isArray(p.tvs)) {
          for (const tv of p.tvs) {
            const tk = `tv:${getTvIdentityKey(tv)}`;
            activeConfigKeys.add(tk);
            const th = hashObject(tv);
            const tp = state.items[tk];
            if (!tp || tp.hash !== th || tp.deleted) {
              state.items[tk] = { hash: th, updatedAt: tp ? now : files['config.json'].updatedAt, deleted: false };
            }
          }
        }
      }

      for (const a of (Array.isArray(parsedConfig.accessories) ? parsedConfig.accessories : [])) {
        const ak = getAccessoryKey(a);
        if (!ak) continue;
        activeConfigKeys.add(ak);
        const ah = hashObject(a);
        const ap = state.items[ak];
        if (!ap || ap.hash !== ah || ap.deleted) {
          state.items[ak] = { hash: ah, updatedAt: ap ? now : files['config.json'].updatedAt, deleted: false };
        }
      }

      for (const [k, prev] of Object.entries(state.items)) {
        if (!activeConfigKeys.has(k) && !prev.deleted) {
          state.items[k] = { hash: '', updatedAt: now, deleted: true, explicitEdit: true };
        }
      }
    }

    this._writeSyncState(state);

    return {
      protocol: PROTOCOL_ID,
      nodeId: this.nodeId,
      role: this.role,
      sentAt: now,
      parsedConfig,
      meta: {
        items: state.items,
        files: state.files
      },
      pairedBridgeHexList: Array.from(pairedBridgeHexSet),
      files
    };
  }

  _saveRollingConfigBackup(rawBuf) {
    try {
      fs.mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const bkPath = path.join(this.backupDir, `config.${stamp}.json`);
      atomicWriteBuffer(bkPath, rawBuf, 0o600);
      const list = fs.readdirSync(this.backupDir)
        .filter(f => f.startsWith('config.') && f.endsWith('.json'))
        .sort();
      while (list.length > 5) {
        const oldest = list.shift();
        try { fs.unlinkSync(path.join(this.backupDir, oldest)); } catch {}
      }
    } catch {}
  }

  _applyPeerSnapshot(remoteSnap) {
    if (!remoteSnap || typeof remoteSnap !== 'object' || remoteSnap.protocol !== PROTOCOL_ID) {
      throw new Error('Unsupported peer snapshot format.');
    }
    const localSnap = this._collectLocalSnapshot();
    const state = this._readSyncState();
    state.items = state.items || {};
    state.files = state.files || {};
    state.syncedPeers = state.syncedPeers || {};
    const peerNodeKey = String(remoteSnap.nodeId || remoteSnap.role || 'peer');
    const isInitialPairSync = !state.syncedPeers[peerNodeKey];

    const { physical } = getPhysicalLanInterfaces(this.networkInterfacesFn());
    const localAdapterName = physical[0]?.name || '';

    const pairedSet = new Set([
      ...(localSnap.pairedBridgeHexList || []),
      ...(Array.isArray(remoteSnap.pairedBridgeHexList) ? remoteSnap.pairedBridgeHexList : [])
    ]);

    const appliedPaths = [];
    this.suppressWatcherUntil = Date.now() + 5000;

    // 1. Smart merge config.json
    if (localSnap.parsedConfig || remoteSnap.parsedConfig) {
      const mergedCfg = mergeHomebridgeConfigs({
        localConfig: localSnap.parsedConfig || {},
        remoteConfig: remoteSnap.parsedConfig || {},
        localMeta: localSnap.meta || {},
        remoteMeta: remoteSnap.meta || {},
        localRole: this.role,
        localAdapterName,
        pairedBridgeHexSet: pairedSet,
        isInitialPairSync
      });

      const nextCfgBuf = Buffer.from(JSON.stringify(mergedCfg, null, 4) + '\n', 'utf8');
      const curCfgSha = localSnap.files['config.json']?.sha256 || '';
      const nextCfgSha = sha256Hex(nextCfgBuf);
      const curSemanticHash = localSnap.parsedConfig ? hashObject(localSnap.parsedConfig) : '';
      const nextSemanticHash = hashObject(mergedCfg);

      if (curSemanticHash !== nextSemanticHash || !curCfgSha) {
        if (localSnap.files['config.json']?.dataB64) {
          this._saveRollingConfigBackup(Buffer.from(localSnap.files['config.json'].dataB64, 'base64'));
        }
        atomicWriteBuffer(path.join(this.storageDir, 'config.json'), nextCfgBuf, 0o600);
        state.files['config.json'] = { sha256: nextCfgSha, updatedAt: Date.now(), deleted: false };
        appliedPaths.push('config.json');
      }

      // Record merged item hashes & sync baseline so subsequent edits/deletions on either side propagate accurately
      const baselineTime = Math.max(Date.now(), Number(remoteSnap.sentAt) || 0);
      const mergedActiveKeys = new Set();
      for (const p of (mergedCfg.platforms || [])) {
        const k = getPlatformKey(p);
        if (!k) continue;
        mergedActiveKeys.add(k);
        state.items[k] = {
          hash: hashObject(stripLocalOnlyFieldsForComparison(p)),
          updatedAt: Math.max(state.items[k]?.updatedAt || 0, remoteSnap.meta?.items?.[k]?.updatedAt || 0, baselineTime),
          deleted: false,
          explicitEdit: true
        };
        if (p.platform === 'DysonPureCoolPlatform' && Array.isArray(p.devices)) {
          for (const d of p.devices) {
            const serial = getDysonDeviceSerial(d);
            if (!serial) continue;
            const dk = `dyson:${serial}`;
            mergedActiveKeys.add(dk);
            const rev = Math.max(state.items[dk]?.updatedAt || 0, remoteSnap.meta?.items?.[dk]?.updatedAt || 0, baselineTime);
            state.items[dk] = { hash: hashObject(d), rev, updatedAt: rev, deleted: false };
          }
        }
        if ((p.platform === 'BraviaPlatform' || p.platform === 'BraviaOSPlatform') && Array.isArray(p.tvs)) {
          for (const tv of p.tvs) {
            const tk = `tv:${getTvIdentityKey(tv)}`;
            mergedActiveKeys.add(tk);
            const rev = Math.max(state.items[tk]?.updatedAt || 0, remoteSnap.meta?.items?.[tk]?.updatedAt || 0, baselineTime);
            state.items[tk] = { hash: hashObject(tv), updatedAt: rev, deleted: false };
          }
        }
      }
      for (const a of (mergedCfg.accessories || [])) {
        const ak = getAccessoryKey(a);
        if (!ak) continue;
        mergedActiveKeys.add(ak);
        const rev = Math.max(state.items[ak]?.updatedAt || 0, remoteSnap.meta?.items?.[ak]?.updatedAt || 0, baselineTime);
        state.items[ak] = { hash: hashObject(a), updatedAt: rev, deleted: false };
      }
      for (const [k, rVal] of Object.entries(remoteSnap.meta?.items || {})) {
        if (!mergedActiveKeys.has(k) && rVal?.deleted) {
          state.items[k] = { hash: '', updatedAt: Math.max(rVal.updatedAt || 0, baselineTime), deleted: true, explicitEdit: true };
        }
      }
    }

    // 2. Atomic encrypted vault pair check (vault.key + session.enc.json MUST always travel together!)
    const remoteFiles = remoteSnap.files && typeof remoteSnap.files === 'object' ? remoteSnap.files : {};
    const handledPaths = new Set(['config.json']);

    const vaultPairs = [
      ['plugin-persist/homebridge-whirlpool-laundry/vault.key', 'plugin-persist/homebridge-whirlpool-laundry/session.enc.json'],
      ['plugin-persist/homebridge-peloton-bike/vault.key', 'plugin-persist/homebridge-peloton-bike/session.enc.json'],
      ['plugin-persist/homebridge-peloton-bike/adb-vault.key', 'plugin-persist/homebridge-peloton-bike/adbkey.enc.json']
    ];
    for (const [vKeyRel, vSessRel] of vaultPairs) {
      if (remoteFiles[vKeyRel] && remoteFiles[vSessRel]) {
        handledPaths.add(vKeyRel);
        handledPaths.add(vSessRel);
        const lSess = localSnap.files[vSessRel];
        const rSess = remoteFiles[vSessRel];
        const remoteVaultWins = !lSess || !localSnap.files[vKeyRel] ||
          (Number(rSess.savedAtMs) > Number(lSess.savedAtMs)) ||
          (!rSess.savedAtMs && Number(rSess.updatedAt) > Number(lSess.updatedAt));

        if (remoteVaultWins && (rSess.sha256 !== lSess?.sha256 || remoteFiles[vKeyRel].sha256 !== localSnap.files[vKeyRel]?.sha256)) {
          for (const rel of [vKeyRel, vSessRel]) {
            const rf = remoteFiles[rel];
            const buf = Buffer.from(String(rf.dataB64 || ''), 'base64');
            if (buf.length > MAX_FILE_BYTES || sha256Hex(buf) !== rf.sha256) continue;
            if (rel.endsWith('.json')) JSON.parse(buf.toString('utf8'));
            const dest = path.join(this.storageDir, ...rel.split('/'));
            atomicWriteBuffer(dest, buf, 0o600);
            state.files[rel] = { sha256: rf.sha256, updatedAt: Math.max(Date.now(), Number(rf.updatedAt) || 0), deleted: false };
            appliedPaths.push(rel);
          }
        }
      } else if (
        remoteSnap.meta?.files?.[vSessRel]?.deleted &&
        localSnap.files[vSessRel] &&
        Number(remoteSnap.meta.files[vSessRel].updatedAt) > Number(localSnap.files[vSessRel].updatedAt)
      ) {
        handledPaths.add(vKeyRel);
        handledPaths.add(vSessRel);
        for (const rel of [vKeyRel, vSessRel]) {
          const dest = path.join(this.storageDir, ...rel.split('/'));
          try { if (fs.existsSync(dest) && !fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest); } catch {}
          state.files[rel] = { sha256: '', updatedAt: Date.now(), deleted: true };
          appliedPaths.push(rel);
        }
      }
    }

    // 3. Reconcile all remaining whitelisted files (persist/, accessories/, plugin-persist/, .uix-dashboard.json)
    for (const [relPath, rf] of Object.entries(remoteFiles)) {
      if (handledPaths.has(relPath)) continue;
      if (!isAllowedSyncRelativePath(relPath)) continue;
      if (!rf || typeof rf !== 'object' || typeof rf.dataB64 !== 'string') continue;

      const lf = localSnap.files[relPath];
      if (lf && lf.sha256 === rf.sha256) continue;

      // Never overwrite a paired Apple Home AccessoryInfo with an unpaired one!
      if (ALLOWED_PERSIST_ACC_RE.test(relPath)) {
        const lPaired = Number(lf?.pairedCount) || 0;
        const rPaired = Number(rf.pairedCount) || 0;
        if (lPaired > 0 && rPaired === 0) continue;
        if (lf && lPaired === rPaired && Number(lf.updatedAt) >= Number(rf.updatedAt) && Number(lf.configVersion) >= Number(rf.configVersion)) {
          continue;
        }
      } else if (lf && Number(lf.updatedAt) >= Number(rf.updatedAt)) {
        continue;
      }

      const buf = Buffer.from(rf.dataB64, 'base64');
      if (buf.length > MAX_FILE_BYTES || sha256Hex(buf) !== rf.sha256) {
        continue;
      }
      if (relPath.endsWith('.json') || ALLOWED_CACHED_ACC_RE.test(relPath)) {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          if (ALLOWED_CACHED_ACC_RE.test(relPath) && !Array.isArray(parsed)) continue;
          if (!ALLOWED_CACHED_ACC_RE.test(relPath) && (!parsed || typeof parsed !== 'object')) continue;
        } catch {
          continue;
        }
      }

      const dest = path.join(this.storageDir, ...relPath.split('/'));
      atomicWriteBuffer(dest, buf, 0o600);
      state.files[relPath] = { sha256: rf.sha256, updatedAt: Math.max(Date.now(), Number(rf.updatedAt) || 0), deleted: false };
      appliedPaths.push(relPath);
    }

    state.syncedPeers[peerNodeKey] = new Date().toISOString();
    this._writeSyncState(state);
    this.suppressWatcherUntil = Date.now() + 3000;
    return appliedPaths;
  }

  _readRequestBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new Error('Payload too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  _startSyncServer() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        req.socket.setTimeout(10000, () => req.destroy());
        const remoteIp = normalizeIp(req.socket?.remoteAddress);
        const { physical } = getPhysicalLanInterfaces(this.networkInterfacesFn());

        if (!isSamePhysicalSubnet(remoteIp, physical, this.allowLoopbackPeers)) {
          res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Forbidden: private home LAN subnet only.' }));
          return;
        }

        if (this._isRateLimited(remoteIp)) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Too many failed authentication attempts.' }));
          return;
        }

        let pathname = '/';
        try {
          pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        } catch {}

        if (req.method === 'GET' && pathname === '/sync/ping') {
          const ts = Date.now();
          const pingKey = hkdfDerive(this.psk, Buffer.alloc(32), 'hb-lan-sync-ping-v1', 32);
          const mac = crypto.createHmac('sha256', pingKey)
            .update(`${PROTOCOL_ID}:${this.role}:${this.nodeId}:${ts}`)
            .digest('hex');
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ protocol: PROTOCOL_ID, role: this.role, nodeId: this.nodeId, ts, mac }));
          return;
        }

        if (req.method === 'POST' && pathname === '/sync/hello') {
          try {
            this._pruneCaches();
            const raw = await this._readRequestBody(req, MAX_HANDSHAKE_BYTES);
            const body = JSON.parse(raw);
            if (body?.protocol !== PROTOCOL_ID || typeof body.clientNonce !== 'string' || typeof body.clientPub !== 'string' || typeof body.mac !== 'string') {
              this._recordAuthFailure(remoteIp);
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Invalid hello request.' }));
              return;
            }
            const ts = Number(body.ts) || 0;
            if (Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) {
              this._recordAuthFailure(remoteIp);
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Clock skew exceeded.' }));
              return;
            }
            if (this.usedNonces.has(body.clientNonce)) {
              this._recordAuthFailure(remoteIp);
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Replay detected.' }));
              return;
            }

            const helloAuthKey = hkdfDerive(this.psk, Buffer.alloc(32), 'hb-lan-sync-hello-mac-v1', 32);
            const expectedMac = crypto.createHmac('sha256', helloAuthKey)
              .update(`${PROTOCOL_ID}:${body.role}:${body.nodeId}:${ts}:${body.clientNonce}:${body.clientPub}`)
              .digest();
            const givenMac = Buffer.from(body.mac, 'hex');
            if (givenMac.length !== expectedMac.length || !crypto.timingSafeEqual(givenMac, expectedMac)) {
              this._recordAuthFailure(remoteIp);
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Sync key mismatch (pair both computers with the same HBSYNC1 token).' }));
              return;
            }

            this.usedNonces.set(body.clientNonce, Date.now() + MAX_CLOCK_SKEW_MS * 2);

            const clientPubKey = crypto.createPublicKey({
              key: Buffer.from(body.clientPub, 'base64'),
              format: 'der',
              type: 'spki'
            });
            const { publicKey: serverPubKey, privateKey: serverPrivKey } = crypto.generateKeyPairSync('x25519');
            const sharedSecret = crypto.diffieHellman({ privateKey: serverPrivKey, publicKey: clientPubKey });
            const serverPubDerB64 = serverPubKey.export({ format: 'der', type: 'spki' }).toString('base64');
            const serverNonce = crypto.randomBytes(32).toString('hex');
            const sessionId = crypto.randomBytes(16).toString('hex');

            const salt = Buffer.concat([Buffer.from(body.clientNonce, 'hex'), Buffer.from(serverNonce, 'hex')]);
            const ikm = Buffer.concat([sharedSecret, this.psk]);
            const c2sKey = hkdfDerive(ikm, salt, `${PROTOCOL_ID}:c2s:${sessionId}`, 32);
            const s2cKey = hkdfDerive(ikm, salt, `${PROTOCOL_ID}:s2c:${sessionId}`, 32);
            const serverProofKey = hkdfDerive(ikm, salt, `${PROTOCOL_ID}:server-proof:${sessionId}`, 32);
            const serverProof = crypto.createHmac('sha256', serverProofKey)
              .update(`${sessionId}:${body.clientNonce}:${serverNonce}:${serverPubDerB64}:${this.role}:${this.nodeId}`)
              .digest('hex');

            this.sessions.set(sessionId, {
              c2sKey,
              s2cKey,
              peerIp: remoteIp,
              peerRole: String(body.role || 'peer'),
              peerNodeId: String(body.nodeId || ''),
              expiresAt: Date.now() + SESSION_TTL_MS
            });

            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({
              protocol: PROTOCOL_ID,
              sessionId,
              serverNonce,
              serverPub: serverPubDerB64,
              role: this.role,
              nodeId: this.nodeId,
              proof: serverProof
            }));
            return;
          } catch {
            this._recordAuthFailure(remoteIp);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Handshake failed.' }));
            return;
          }
        }

        if (req.method === 'POST' && pathname === '/sync/exchange') {
          try {
            this._pruneCaches();
            const raw = await this._readRequestBody(req, MAX_EXCHANGE_BYTES);
            const body = JSON.parse(raw);
            const session = this.sessions.get(String(body?.sessionId || ''));
            if (!session || session.peerIp !== remoteIp || session.expiresAt <= Date.now()) {
              this._recordAuthFailure(remoteIp);
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Invalid or expired session.' }));
              return;
            }
            // Single-use ephemeral session prevents replay
            this.sessions.delete(body.sessionId);

            const peerSnapshot = aesGcmDecryptJson(session.c2sKey, body.envelope, `${PROTOCOL_ID}:c2s:${body.sessionId}`);
            const applied = this._applyPeerSnapshot(peerSnapshot);
            const updatedLocalSnapshot = this._collectLocalSnapshot();

            const st = this._readSyncState();
            if (net.isIPv4(remoteIp) && !isLoopbackAddress(remoteIp)) {
              st.lastPeerIp = remoteIp;
              this._writeSyncState(st);
            }

            this.lastSyncSummary = {
              lastSyncAt: new Date().toISOString(),
              lastPeerIp: remoteIp,
              lastPeerRole: session.peerRole,
              lastStatus: 'ok',
              lastError: null,
              appliedPaths: applied,
              pushedPaths: []
            };

            const replyEnvelope = aesGcmEncryptJson(
              session.s2cKey,
              { snapshot: updatedLocalSnapshot, serverAppliedPaths: applied },
              `${PROTOCOL_ID}:s2c:${body.sessionId}`
            );
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ sessionId: body.sessionId, envelope: replyEnvelope }));

            if (applied.length > 0) {
              this.logger(`Applied ${applied.length} incoming sync update(s) from ${session.peerRole} (${remoteIp}): ${applied.join(', ')}`);
              if (this.onAppliedChanges) {
                Promise.resolve(this.onAppliedChanges(applied)).catch(err => {
                  this.logger(`onAppliedChanges error: ${err?.message || err}`);
                });
              }
            }
            return;
          } catch (err) {
            this._recordAuthFailure(remoteIp);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Encrypted exchange failed.' }));
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      });

      srv.on('error', err => reject(err));
      srv.listen(this.syncPort, '0.0.0.0', () => {
        this.syncServer = srv;
        this.syncPort = srv.address().port;
        resolve();
      });
    });
  }

  _httpPostJson(ip, port, urlPath, payloadObj, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const bodyBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
      const req = http.request({
        host: ip,
        port,
        path: urlPath,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': bodyBuf.length
        }
      }, res => {
        const chunks = [];
        let total = 0;
        res.on('data', c => {
          total += c.length;
          if (total > MAX_EXCHANGE_BYTES) {
            req.destroy();
            reject(new Error('Peer response exceeded size limit'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = JSON.parse(text); } catch {}
          resolve({ statusCode: res.statusCode || 0, body: parsed });
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
      req.on('error', reject);
      req.write(bodyBuf);
      req.end();
    });
  }

  verifyRemotePeerPing(ip, port = this.syncPort, timeoutMs = 1000) {
    return new Promise(resolve => {
      let done = false;
      const finish = val => { if (!done) { done = true; resolve(val); } };
      const req = http.get({ host: ip, port, path: '/sync/ping', timeout: timeoutMs }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (raw.length < 4096) raw += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(raw);
            if (j?.protocol !== PROTOCOL_ID || j.nodeId === this.nodeId) return finish(null);
            if (Math.abs(Date.now() - Number(j.ts || 0)) > MAX_CLOCK_SKEW_MS) return finish(null);
            const pingKey = hkdfDerive(this.psk, Buffer.alloc(32), 'hb-lan-sync-ping-v1', 32);
            const expected = crypto.createHmac('sha256', pingKey)
              .update(`${PROTOCOL_ID}:${j.role}:${j.nodeId}:${j.ts}`)
              .digest();
            const given = Buffer.from(String(j.mac || ''), 'hex');
            if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) {
              return finish({ ip, role: j.role, nodeId: j.nodeId, authenticated: true });
            }
            return finish({ ip, role: j.role, nodeId: j.nodeId, authenticated: false });
          } catch {
            finish(null);
          }
        });
      });
      req.on('timeout', () => { req.destroy(); finish(null); });
      req.on('error', () => finish(null));
    });
  }

  async discoverPeerIp(candidateIp = null) {
    const { localIps, physical } = getPhysicalLanInterfaces(this.networkInterfacesFn());
    const candidates = [];
    if (candidateIp && !localIps.has(candidateIp)) candidates.push(candidateIp);

    const st = this._readSyncState();
    if (st.lastPeerIp && !localIps.has(st.lastPeerIp) && !candidates.includes(st.lastPeerIp)) {
      candidates.push(st.lastPeerIp);
    }

    const valveFile = path.join(this.storageDir, 'macbook-valve.json');
    if (fs.existsSync(valveFile)) {
      try {
        const vj = JSON.parse(fs.readFileSync(valveFile, 'utf8'));
        if (vj?.lastKnownMacIp && !localIps.has(vj.lastKnownMacIp) && !candidates.includes(vj.lastKnownMacIp)) {
          candidates.push(vj.lastKnownMacIp);
        }
      } catch {}
    }

    for (const ip of candidates) {
      const hit = await this.verifyRemotePeerPing(ip, this.syncPort, 900);
      if (hit) return hit;
    }

    // Fast /24 sweep on syncPort across physical LAN interfaces
    for (const iface of physical) {
      const pref = iface.address.split('.').slice(0, 3).join('.');
      const all = [];
      for (let i = 2; i <= 254; i++) {
        const ip = `${pref}.${i}`;
        if (!localIps.has(ip)) all.push(ip);
      }
      for (let i = 0; i < all.length; i += 64) {
        const batch = all.slice(i, i + 64);
        const open = await Promise.all(batch.map(ip => new Promise(r => {
          const s = net.connect({ host: ip, port: this.syncPort });
          let settled = false;
          const fin = ok => { if (!settled) { settled = true; s.destroy(); r(ok ? ip : null); } };
          s.setTimeout(380, () => fin(false));
          s.on('connect', () => fin(true));
          s.on('error', () => fin(false));
        })));
        for (const ip of open.filter(Boolean)) {
          const hit = await this.verifyRemotePeerPing(ip, this.syncPort, 1000);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  async syncWithPeer({ candidateIp = null, targetPort = this.syncPort } = {}) {
    if (this.syncInFlight) {
      return { ok: false, skipped: true, reason: 'Sync already in progress' };
    }
    this.syncInFlight = true;
    try {
      let peerIp = candidateIp;
      if (!peerIp) {
        const found = await this.discoverPeerIp();
        if (!found) {
          return { ok: false, offline: true, reason: 'Peer computer not reachable on home Wi-Fi right now.' };
        }
        peerIp = found.ip;
      }

      const clientNonce = crypto.randomBytes(32).toString('hex');
      const { publicKey: clientPubKey, privateKey: clientPrivKey } = crypto.generateKeyPairSync('x25519');
      const clientPubDerB64 = clientPubKey.export({ format: 'der', type: 'spki' }).toString('base64');
      const ts = Date.now();
      const helloAuthKey = hkdfDerive(this.psk, Buffer.alloc(32), 'hb-lan-sync-hello-mac-v1', 32);
      const mac = crypto.createHmac('sha256', helloAuthKey)
        .update(`${PROTOCOL_ID}:${this.role}:${this.nodeId}:${ts}:${clientNonce}:${clientPubDerB64}`)
        .digest('hex');

      const helloRes = await this._httpPostJson(peerIp, targetPort, '/sync/hello', {
        protocol: PROTOCOL_ID,
        role: this.role,
        nodeId: this.nodeId,
        ts,
        clientNonce,
        clientPub: clientPubDerB64,
        mac
      }, 6000);

      if (helloRes.statusCode !== 200 || !helloRes.body?.sessionId) {
        const errMsg = helloRes.body?.error || `Peer handshake failed (HTTP ${helloRes.statusCode})`;
        this.lastSyncSummary = { ...this.lastSyncSummary, lastStatus: 'error', lastError: errMsg, lastPeerIp: peerIp };
        return { ok: false, error: errMsg, peerIp };
      }

      const { sessionId, serverNonce, serverPub, role: peerRole, nodeId: peerNodeId, proof } = helloRes.body;
      const serverPubKey = crypto.createPublicKey({
        key: Buffer.from(serverPub, 'base64'),
        format: 'der',
        type: 'spki'
      });
      const sharedSecret = crypto.diffieHellman({ privateKey: clientPrivKey, publicKey: serverPubKey });
      const salt = Buffer.concat([Buffer.from(clientNonce, 'hex'), Buffer.from(serverNonce, 'hex')]);
      const ikm = Buffer.concat([sharedSecret, this.psk]);
      const c2sKey = hkdfDerive(ikm, salt, `${PROTOCOL_ID}:c2s:${sessionId}`, 32);
      const s2cKey = hkdfDerive(ikm, salt, `${PROTOCOL_ID}:s2c:${sessionId}`, 32);
      const serverProofKey = hkdfDerive(ikm, salt, `${PROTOCOL_ID}:server-proof:${sessionId}`, 32);

      const expectedProof = crypto.createHmac('sha256', serverProofKey)
        .update(`${sessionId}:${clientNonce}:${serverNonce}:${serverPub}:${peerRole}:${peerNodeId}`)
        .digest();
      const givenProof = Buffer.from(String(proof || ''), 'hex');
      if (givenProof.length !== expectedProof.length || !crypto.timingSafeEqual(givenProof, expectedProof)) {
        throw new Error('Peer mutual authentication proof failed.');
      }

      const localSnapshot = this._collectLocalSnapshot();
      const reqEnvelope = aesGcmEncryptJson(c2sKey, localSnapshot, `${PROTOCOL_ID}:c2s:${sessionId}`);
      const exRes = await this._httpPostJson(peerIp, targetPort, '/sync/exchange', {
        sessionId,
        envelope: reqEnvelope
      }, 15000);

      if (exRes.statusCode !== 200 || !exRes.body?.envelope) {
        throw new Error(exRes.body?.error || `Encrypted exchange failed (HTTP ${exRes.statusCode})`);
      }

      const decryptedReply = aesGcmDecryptJson(s2cKey, exRes.body.envelope, `${PROTOCOL_ID}:s2c:${sessionId}`);
      const appliedLocally = this._applyPeerSnapshot(decryptedReply.snapshot);
      const pushedToPeer = Array.isArray(decryptedReply.serverAppliedPaths) ? decryptedReply.serverAppliedPaths : [];

      if (net.isIPv4(peerIp) && !isLoopbackAddress(peerIp)) {
        const st = this._readSyncState();
        st.lastPeerIp = peerIp;
        this._writeSyncState(st);
      }

      this.lastSyncSummary = {
        lastSyncAt: new Date().toISOString(),
        lastPeerIp: peerIp,
        lastPeerRole: peerRole,
        lastStatus: 'ok',
        lastError: null,
        appliedPaths: appliedLocally,
        pushedPaths: pushedToPeer
      };

      if (appliedLocally.length > 0) {
        this.logger(`Pulled & applied ${appliedLocally.length} sync update(s) from ${peerRole} (${peerIp}): ${appliedLocally.join(', ')}`);
        if (this.onAppliedChanges) {
          await this.onAppliedChanges(appliedLocally);
        }
      }
      if (pushedToPeer.length > 0) {
        this.logger(`Pushed ${pushedToPeer.length} sync update(s) to ${peerRole} (${peerIp}): ${pushedToPeer.join(', ')}`);
      }

      return {
        ok: true,
        peerIp,
        peerRole,
        appliedLocally,
        pushedToPeer
      };
    } catch (err) {
      const msg = err?.message || String(err);
      this.lastSyncSummary = { ...this.lastSyncSummary, lastStatus: 'error', lastError: msg };
      return { ok: false, error: msg };
    } finally {
      this.syncInFlight = false;
    }
  }

  getInventorySummary() {
    const cfgPath = path.join(this.storageDir, 'config.json');
    let cfg = {};
    try {
      if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {}
    const platforms = Array.isArray(cfg.platforms) ? cfg.platforms : [];
    const dyson = platforms.find(p => p?.platform === 'DysonPureCoolPlatform');
    const bravia = platforms.find(p => p?.platform === 'BraviaPlatform' || p?.platform === 'BraviaOSPlatform');
    const whirlpool = platforms.find(p => p?.platform === 'WhirlpoolLaundryPlatform');
    const wpVaultExists = fs.existsSync(path.join(this.storageDir, 'plugin-persist', 'homebridge-whirlpool-laundry', 'session.enc.json'));
    const peloton = platforms.find(p => p?.platform === 'PelotonBikePlatform');
    const pelotonVaultExists = fs.existsSync(path.join(this.storageDir, 'plugin-persist', 'homebridge-peloton-bike', 'session.enc.json'));

    return {
      role: this.role,
      keyFingerprint: this.keyFingerprint,
      syncPort: this.syncPort,
      portalPort: this.portalPort,
      lastSync: this.lastSyncSummary,
      platforms: platforms
        .filter(p => p && p.platform && p.platform !== 'config')
        .map(p => ({
          name: p.name || p.platform,
          platform: p.platform,
          childBridge: Boolean(p._bridge?.username)
        })),
      dysonCount: Array.isArray(dyson?.devices) ? dyson.devices.length : 0,
      dysonNames: Array.isArray(dyson?.devices)
        ? dyson.devices.map(d => getDysonDeviceSerial(d)).filter(Boolean)
        : [],
      sonyTvs: Array.isArray(bravia?.tvs)
        ? bravia.tvs.map(t => ({
            name: t.name,
            ip: t.ip,
            functionsAccessory: Boolean(t.functionsAccessory),
            muteSwitch: Boolean(t.muteSwitch)
          }))
        : [],
      whirlpoolConfigured: Boolean(whirlpool),
      whirlpoolPaired: wpVaultExists,
      pelotonConfigured: Boolean(peloton),
      pelotonPaired: pelotonVaultExists
    };
  }

  _startPortalServer() {
    if (this.portalPort === null || this.portalPort < 0 || Number.isNaN(this.portalPort)) return Promise.resolve();
    return new Promise(resolve => {
      const srv = http.createServer(async (req, res) => {
        const port = this.portalPort;
        if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHostHeader(req.headers.host, port)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden: localhost access only.');
          return;
        }
        if (req.method === 'POST' && !isAllowedOrigin(req.headers.origin, port)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Cross-origin request blocked.' }));
          return;
        }

        const secHeaders = {
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
        };

        let pathname = '/';
        try {
          pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        } catch {}

        if (req.method === 'GET' && pathname === '/') {
          res.writeHead(302, { ...secHeaders, Location: '/pair' });
          res.end();
          return;
        }

        if (req.method === 'GET' && pathname === '/api/status') {
          res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...this.getInventorySummary() }));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/pair') {
          try {
            const raw = await this._readRequestBody(req, 4096);
            const body = JSON.parse(raw || '{}');
            const fp = this.setPairingToken(body.token);
            const syncRes = await this.syncWithPeer({ candidateIp: body.peerIp || null });
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, keyFingerprint: fp, sync: syncRes, status: this.getInventorySummary() }));
          } catch (err) {
            res.writeHead(400, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (req.method === 'POST' && pathname === '/api/sync-now') {
          try {
            const raw = await this._readRequestBody(req, 4096);
            const body = raw ? JSON.parse(raw) : {};
            const syncRes = await this.syncWithPeer({ candidateIp: body.peerIp || null });
            res.writeHead(200, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: syncRes.ok, sync: syncRes, status: this.getInventorySummary() }));
          } catch (err) {
            res.writeHead(500, { ...secHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (req.method === 'GET' && pathname === '/pair') {
          res.writeHead(200, { ...secHeaders, 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderPortalHtml(this.role, this.keyFingerprint));
          return;
        }

        res.writeHead(404, { ...secHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      });

      srv.on('error', () => resolve());
      srv.listen(this.portalPort, '127.0.0.1', () => {
        this.portalServer = srv;
        this.portalPort = srv.address().port;
        resolve();
      });
    });
  }

  _startWatchers() {
    if (!this.enableWatcher) return;
    const triggerSync = () => {
      if (Date.now() < this.suppressWatcherUntil) return;
      if (this.watchDebounceTimer) clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = setTimeout(() => {
        this.watchDebounceTimer = null;
        if (Date.now() < this.suppressWatcherUntil) return;
        this.syncWithPeer().catch(() => {});
      }, WATCH_DEBOUNCE_MS);
      if (typeof this.watchDebounceTimer.unref === 'function') this.watchDebounceTimer.unref();
    };

    const watchDirs = [
      this.storageDir,
      path.join(this.storageDir, 'persist'),
      path.join(this.storageDir, 'plugin-persist'),
      path.join(this.storageDir, 'accessories')
    ];

    for (const d of watchDirs) {
      try {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        const w = fs.watch(d, { recursive: d.endsWith('plugin-persist') }, (_evt, filename) => {
          const name = String(filename || '');
          if (!name) return;
          if (
            name.includes('lan-sync') ||
            name.includes('valve') ||
            name.endsWith('.log') ||
            name.endsWith('.tmp') ||
            name.endsWith('.bak') ||
            name.endsWith('.lock') ||
            name.endsWith('.pid')
          ) {
            return;
          }
          triggerSync();
        });
        w.on('error', () => {});
        this.watchers.push(w);
      } catch {}
    }

    // Periodic background reconciliation every 45s in case peer just woke up on Wi-Fi
    this.periodicTimer = setInterval(() => {
      this.syncWithPeer().catch(() => {});
    }, 45000);
    if (typeof this.periodicTimer.unref === 'function') this.periodicTimer.unref();
  }

  _startDiscoveryBeacon() {
    if (!this.enableDiscovery) return;
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const ip = normalizeIp(rinfo?.address);
        const { localIps, physical } = getPhysicalLanInterfaces(this.networkInterfacesFn());
        if (localIps.has(ip) || !isSamePhysicalSubnet(ip, physical, false)) return;
        const text = msg.toString('utf8');
        if (!text.startsWith(DISCOVERY_MAGIC + ':')) return;
        const parts = text.split(':');
        if (parts[2] && parts[2] !== this.nodeId) {
          this.syncWithPeer({ candidateIp: ip }).catch(() => {});
        }
      });
      sock.bind(this.syncPort, () => {
        try {
          sock.setBroadcast(true);
          const { physical } = getPhysicalLanInterfaces(this.networkInterfacesFn());
          for (const iface of physical) {
            const bcast = iface.address.split('.').slice(0, 3).join('.') + '.255';
            const pkt = Buffer.from(`${DISCOVERY_MAGIC}:${this.role}:${this.nodeId}`, 'utf8');
            try { sock.send(pkt, this.syncPort, bcast); } catch {}
          }
        } catch {}
      });
      if (typeof sock.unref === 'function') sock.unref();
      this.discoverySocket = sock;
    } catch {}
  }

  async start() {
    await this._startSyncServer();
    await this._startPortalServer();
    this._startWatchers();
    this._startDiscoveryBeacon();
    return this;
  }

  async stop() {
    if (this.watchDebounceTimer) clearTimeout(this.watchDebounceTimer);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    for (const w of this.watchers) {
      try { w.close(); } catch {}
    }
    this.watchers = [];
    if (this.discoverySocket) {
      try { this.discoverySocket.close(); } catch {}
      this.discoverySocket = null;
    }
    if (this.portalServer) {
      await new Promise(r => this.portalServer.close(r));
      this.portalServer = null;
    }
    if (this.syncServer) {
      await new Promise(r => this.syncServer.close(r));
      this.syncServer = null;
    }
  }
}

function renderPortalHtml(role, fingerprint) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>MacBook ↔ Windows Encrypted Sync · Homebridge</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b1020;color:#e9edf6;margin:0;padding:28px 16px}
    .wrap{max-width:860px;margin:0 auto}
    .card{background:#141b2e;border:1px solid #26304a;border-radius:18px;padding:22px;margin-bottom:16px;box-shadow:0 10px 30px rgba(0,0,0,.45)}
    .badge{display:inline-block;background:rgba(34,197,94,.16);color:#4ade80;border:1px solid rgba(34,197,94,.35);padding:5px 11px;border-radius:99px;font-size:12px;font-weight:700}
    h1{margin:10px 0 6px;font-size:24px}
    h2{margin:0 0 10px;font-size:17px}
    p,li{color:#9aa4ba;line-height:1.55;font-size:14px}
    input{width:100%;box-sizing:border-box;background:#0b1020;border:1px solid #334155;color:#f8fafc;border-radius:10px;padding:11px 12px;font:14px ui-monospace,Menlo,Consolas,monospace;margin-bottom:10px}
    button{background:linear-gradient(135deg,#4f46e5,#06b6d4);color:#fff;border:none;border-radius:10px;padding:10px 18px;font-weight:700;cursor:pointer;font-size:14px;margin-right:8px}
    code{background:#0b1020;color:#38bdf8;padding:2px 6px;border-radius:6px;font-size:13px}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin-top:12px}
    .tile{background:#0f172a;border:1px solid #26304a;border-radius:12px;padding:12px}
    .tile b{display:block;font-size:15px;color:#f8fafc;margin-top:4px}
    #msg{margin-top:10px;font-size:13.5px;color:#38bdf8}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <span class="badge">X25519 + AES-256-GCM · LOCALHOST ONLY (127.0.0.1)</span>
      <h1>MacBook Pro ↔ Windows Encrypted Homebridge Sync</h1>
      <p>Role: <code>${role}</code> · Active Key Fingerprint: <code id="fp">#${fingerprint}</code> · Both computers must share the same key fingerprint to sync devices, Dyson, Whirlpool Washer/Dryer, and Sony TV Functions automatically.</p>
      <button id="btn-sync">Sync Now</button>
      <div id="msg"></div>
      <div class="grid" id="summary"></div>
    </div>
    <div class="card">
      <h2>Link Key Token (One-Time Setup)</h2>
      <p>Paste the <code>HBSYNC1-...</code> token printed by <code>sync-homebridge</code> on your other computer (optional Peer IP if on a guest/segmented VLAN):</p>
      <input id="tok" type="password" autocomplete="off" placeholder="HBSYNC1-..."/>
      <input id="ip" type="text" autocomplete="off" placeholder="Optional peer LAN IP (e.g. 192.168.1.x — leave blank for auto-discovery)"/>
      <button id="btn-pair">Save Key &amp; Sync</button>
    </div>
  </div>
  <script>
    const msg = document.getElementById('msg');
    function render(s) {
      document.getElementById('fp').textContent = '#' + s.keyFingerprint;
      const tvs = (s.sonyTvs || []).map(t => t.name + (t.functionsAccessory ? ' (+Functions)' : '')).join(', ') || 'None';
      const ls = s.lastSync || {};
      document.getElementById('summary').innerHTML = [
        ['Last Sync', ls.lastSyncAt ? (ls.lastStatus + ' (' + (ls.lastPeerIp || '') + ')') : 'Waiting for peer'],
        ['Dyson Devices', s.dysonCount + ' paired'],
        ['Whirlpool Laundry', s.whirlpoolPaired ? 'Paired (Encrypted Vault)' : (s.whirlpoolConfigured ? 'Ready to pair (:48001)' : 'Not configured')],
        ['Peloton Bike', s.pelotonPaired ? 'Paired (Encrypted Vault)' : (s.pelotonConfigured ? 'Ready to pair (:48003)' : 'Not configured')],
        ['Sony Bravia TVs', tvs]
      ].map(([k, v]) => '<div class="tile"><small style="color:#9aa4ba">' + k + '</small><b>' + v + '</b></div>').join('');
    }
    async function load() {
      const r = await fetch('/api/status');
      const j = await r.json();
      if (j.ok) render(j);
    }
    document.getElementById('btn-sync').onclick = async () => {
      msg.textContent = 'Syncing over encrypted LAN channel...';
      const r = await fetch('/api/sync-now', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json();
      if (j.status) render(j.status);
      msg.textContent = j.sync?.ok
        ? ('Synced with ' + j.sync.peerRole + ' (' + j.sync.peerIp + ') — pulled ' + j.sync.appliedLocally.length + ', pushed ' + j.sync.pushedToPeer.length + ' item(s).')
        : ('Sync notice: ' + (j.sync?.error || j.sync?.reason || j.error || 'Peer offline'));
    };
    document.getElementById('btn-pair').onclick = async () => {
      const token = document.getElementById('tok').value.trim();
      const peerIp = document.getElementById('ip').value.trim();
      if (!token) { msg.textContent = 'Enter an HBSYNC1-... token first.'; return; }
      msg.textContent = 'Saving key & syncing...';
      const r = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, peerIp: peerIp || null })
      });
      const j = await r.json();
      if (!j.ok) { msg.textContent = 'Error: ' + j.error; return; }
      document.getElementById('tok').value = '';
      render(j.status);
      msg.textContent = j.sync?.ok
        ? ('Paired (# ' + j.keyFingerprint + ') & synced with ' + j.sync.peerIp + '!')
        : ('Key saved (#' + j.keyFingerprint + '). ' + (j.sync?.error || j.sync?.reason || ''));
    };
    load();
  </script>
</body>
</html>`;
}

module.exports = {
  LanSyncNode,
  PROTOCOL_ID,
  DEFAULT_SYNC_PORT,
  DEFAULT_PORTAL_PORT,
  computeKeyFingerprint,
  formatSyncToken,
  parseSyncToken,
  isAllowedSyncRelativePath,
  isLoopbackAddress,
  isLoopbackHostHeader,
  isAllowedOrigin,
  isSamePhysicalSubnet,
  mergeHomebridgeConfigs
};
