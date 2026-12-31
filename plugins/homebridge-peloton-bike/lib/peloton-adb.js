'use strict';

const { execFile, execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const CMD_CNXN = 0x4e584e43;
const CMD_AUTH = 0x48545541;
const CMD_OPEN = 0x4e45504f;
const CMD_OKAY = 0x59414b4f;
const CMD_CLSE = 0x45534c43;
const CMD_WRTE = 0x45545257;

const ADB_VERSION = 0x01000001;
const ADB_MAXDATA = 256 * 1024;
const ADB_AUTH_TOKEN = 1;
const ADB_AUTH_SIGNATURE = 2;
const ADB_AUTH_RSAPUBLICKEY = 3;

// ASN.1 DigestInfo prefix for SHA-1 (RFC 8017): 30 21 30 09 06 05 2b 0e 03 02 1a 05 00 04 14
const SHA1_DIGEST_INFO_PREFIX = Buffer.from('3021300906052b0e03021a05000414', 'hex');

const PELOTON_APPS = [
  {
    id: 'peloton',
    inputId: 1,
    name: 'Peloton',
    tileName: 'Peloton Home',
    packages: ['com.onepeloton.callisto', 'com.onepeloton.launcher'],
    fallbackKeycode: 'KEYCODE_HOME',
    fallbackUrl: ''
  },
  {
    id: 'netflix',
    inputId: 2,
    name: 'Netflix',
    tileName: 'Peloton Netflix',
    packages: ['com.netflix.mediaclient', 'com.netflix.ninja'],
    fallbackKeycode: '',
    fallbackUrl: 'https://www.netflix.com/browse'
  },
  {
    id: 'disney',
    inputId: 3,
    name: 'Disney+',
    tileName: 'Peloton Disney+',
    packages: [],
    website: 'https://www.disneyplus.com/'
  },
  {
    id: 'youtube',
    inputId: 4,
    name: 'YouTube',
    tileName: 'Peloton YouTube',
    packages: [],
    website: 'https://www.youtube.com/'
  }
];

const KEYEVENTS = {
  WAKE: 'KEYCODE_WAKEUP',
  SLEEP: 'KEYCODE_SLEEP',
  HOME: 'KEYCODE_HOME',
  BACK: 'KEYCODE_BACK',
  UP: 'KEYCODE_DPAD_UP',
  DOWN: 'KEYCODE_DPAD_DOWN',
  LEFT: 'KEYCODE_DPAD_LEFT',
  RIGHT: 'KEYCODE_DPAD_RIGHT',
  SELECT: 'KEYCODE_DPAD_CENTER',
  PLAY_PAUSE: 'KEYCODE_MEDIA_PLAY_PAUSE',
  VOLUME_UP: 'KEYCODE_VOLUME_UP',
  VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN',
  MUTE: 'KEYCODE_VOLUME_MUTE'
};

function isValidLanHost(host, allowLoopback = false) {
  const s = String(host || '').trim();
  if (!net.isIPv4(s)) return false;
  if (allowLoopback && s === '127.0.0.1') return true;
  if (s.startsWith('127.') || s.startsWith('169.254.') || s === '192.168.56.1') return false;
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(s);
}

function resolveFfmpegBinary() {
  const roots = [];
  if (process.env.UIX_CUSTOM_PLUGIN_PATH) roots.push(process.env.UIX_CUSTOM_PLUGIN_PATH);
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  roots.push(
    path.resolve(__dirname, '..', '..', '..'),
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules'
  );
  const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [];
  for (const root of [...roots, ...require.resolve.paths('ffmpeg-for-homebridge')]) {
    const packagePath = path.join(root, 'ffmpeg-for-homebridge');
    try {
      const exported = require(packagePath);
      if (typeof exported === 'string') candidates.push(exported);
    } catch {}
    candidates.push(path.join(packagePath, executable));
  }
  candidates.push(...(process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .map(directory => path.join(directory, executable)));
  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg');
  }
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return executable;
}

function resolveSystemAdbBinary() {
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'adb.exe'));
    }
    candidates.push('adb.exe');
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'adb'));
    candidates.push('/opt/homebrew/bin/adb', '/usr/local/bin/adb', '/usr/bin/adb', 'adb');
  }
  for (const bin of candidates) {
    try {
      if (path.isAbsolute(bin) && !fs.existsSync(bin)) continue;
      execFileSync(bin, ['version'], { timeout: 2500, windowsHide: true, stdio: 'ignore' });
      return bin;
    } catch {}
  }
  return null;
}

function modInversePow2_32(a) {
  // Newton-Raphson inverse modulo 2^32 for odd BigInt a
  const mask = 0xffffffffn;
  let x = 1n;
  for (let i = 0; i < 5; i++) {
    x = (x * (2n - ((a * x) & mask))) & mask;
  }
  return x & mask;
}

function bigIntToLittleEndianBytes(val, byteLength) {
  const buf = Buffer.alloc(byteLength);
  let cur = val;
  for (let i = 0; i < byteLength; i++) {
    buf[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return buf;
}

function encodeAndroidRsaPublicKey(publicKeyPem, label = 'homebridge@peloton') {
  const jwk = crypto.createPublicKey(publicKeyPem).export({ format: 'jwk' });
  const nBytesBe = Buffer.from(jwk.n, 'base64url');
  const eBytesBe = Buffer.from(jwk.e, 'base64url');
  if (nBytesBe.length !== 256) {
    throw new Error(`Expected RSA-2048 modulus (256 bytes), got ${nBytesBe.length}.`);
  }
  const n = BigInt('0x' + nBytesBe.toString('hex'));
  const e = Number(BigInt('0x' + eBytesBe.toString('hex')));
  const mask32 = 0xffffffffn;
  const inv = modInversePow2_32(n & mask32);
  const n0inv = Number((0x100000000n - inv) & mask32);
  const r = 1n << 2048n;
  const rr = (r * r) % n;

  // Android libcrypto_utils RSAPublicKey struct: 4 + 4 + 256 + 256 + 4 = 524 bytes
  const struct = Buffer.alloc(524);
  struct.writeUInt32LE(64, 0); // 64 32-bit words = 2048 bits
  struct.writeUInt32LE(n0inv >>> 0, 4);
  bigIntToLittleEndianBytes(n, 256).copy(struct, 8);
  bigIntToLittleEndianBytes(rr, 256).copy(struct, 264);
  struct.writeUInt32LE(e >>> 0, 520);

  return `${struct.toString('base64')} ${label}`;
}

function signAdbAuthToken(privateKeyPem, tokenBuf) {
  const tok = Buffer.isBuffer(tokenBuf) ? tokenBuf : Buffer.from(tokenBuf);
  if (tok.length !== 20) {
    throw new Error(`Expected 20-byte ADB auth token, got ${tok.length}.`);
  }
  const digestInfo = Buffer.concat([SHA1_DIGEST_INFO_PREFIX, tok]);
  return crypto.privateEncrypt(
    { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
    digestInfo
  );
}

function computeAdbChecksum(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    sum = (sum + buf[i]) >>> 0;
  }
  return sum >>> 0;
}

function buildAdbFrame(command, arg0, arg1, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const hdr = Buffer.alloc(24);
  hdr.writeUInt32LE(command >>> 0, 0);
  hdr.writeUInt32LE(arg0 >>> 0, 4);
  hdr.writeUInt32LE(arg1 >>> 0, 8);
  hdr.writeUInt32LE(data.length >>> 0, 12);
  hdr.writeUInt32LE(computeAdbChecksum(data), 16);
  hdr.writeUInt32LE((command ^ 0xffffffff) >>> 0, 20);
  return data.length ? Buffer.concat([hdr, data]) : hdr;
}

function parseAdbFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 24) {
    const command = buffer.readUInt32LE(offset);
    const arg0 = buffer.readUInt32LE(offset + 4);
    const arg1 = buffer.readUInt32LE(offset + 8);
    const len = buffer.readUInt32LE(offset + 12);
    if (len > 4 * 1024 * 1024) {
      throw new Error('Oversized ADB frame payload');
    }
    if (buffer.length - offset < 24 + len) break;
    const data = buffer.subarray(offset + 24, offset + 24 + len);
    frames.push({ command, arg0, arg1, data });
    offset += 24 + len;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

class AdbKeyStore {
  constructor(vault) {
    this.persistDir = vault.persistDir;
    this.aesKeyFile = path.join(this.persistDir, 'adb-vault.key');
    this.keyFile = path.join(this.persistDir, 'adbkey.enc.json');
    this.cachedKeys = null;
  }

  _getOrCreateAesKey() {
    fs.mkdirSync(this.persistDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.persistDir, 0o700); } catch {}
    if (fs.existsSync(this.aesKeyFile)) {
      const raw = fs.readFileSync(this.aesKeyFile, 'utf8').trim();
      const buf = Buffer.from(raw, 'base64');
      if (buf.length === 32) return buf;
    }
    const fresh = crypto.randomBytes(32);
    const tmp = `${this.aesKeyFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, fresh.toString('base64') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.aesKeyFile);
    try { fs.chmodSync(this.aesKeyFile, 0o600); } catch {}
    return fresh;
  }

  getOrCreateKeyPair() {
    if (this.cachedKeys) return this.cachedKeys;
    const aesKey = this._getOrCreateAesKey();
    if (fs.existsSync(this.keyFile)) {
      try {
        const env = JSON.parse(fs.readFileSync(this.keyFile, 'utf8'));
        const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(env.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
        const pt = Buffer.concat([decipher.update(Buffer.from(env.ct, 'base64')), decipher.final()]);
        const parsed = JSON.parse(pt.toString('utf8'));
        if (parsed?.privateKeyPem && parsed?.publicKeyPem) {
          this.cachedKeys = {
            ...parsed,
            adbPublicKey: encodeAndroidRsaPublicKey(parsed.publicKeyPem)
          };
          return this.cachedKeys;
        }
      } catch {}
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const record = { privateKeyPem: privateKey, publicKeyPem: publicKey };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(record), 'utf8')), cipher.final()]);
    const tag = cipher.getAuthTag();
    const tmp = `${this.keyFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      v: 1,
      savedAt: new Date().toISOString(),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64')
    }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.keyFile);
    try { fs.chmodSync(this.keyFile, 0o600); } catch {}

    this.cachedKeys = {
      ...record,
      adbPublicKey: encodeAndroidRsaPublicKey(publicKey)
    };
    return this.cachedKeys;
  }
}

class PelotonAdbController {
  constructor({ vault, log = console, initialHost = '', initialPort = 5555, allowLoopbackForTest = false } = {}) {
    this.vault = vault;
    this.keyStore = new AdbKeyStore(vault);
    this.configPath = path.join(vault.persistDir, 'adb-screen.json');
    this.log = log;
    this.allowLoopback = Boolean(allowLoopbackForTest);
    this.host = isValidLanHost(initialHost, this.allowLoopback) ? String(initialHost).trim() : '';
    this.port = Number(initialPort) || 5555;
    this.online = false;
    this.authorized = false;
    this.screenAwake = false;
    this.activeAppId = 'peloton';
    this.installedPackages = new Set();
    this.lastError = null;
    this._loadConfig();
  }

  _loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        const j = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        if (j && typeof j === 'object') {
          if (!this.host && isValidLanHost(j.host, this.allowLoopback)) this.host = String(j.host).trim();
          if (Number(j.port) >= 1 && Number(j.port) <= 65535) this.port = Number(j.port);
          if (typeof j.activeAppId === 'string' && PELOTON_APPS.some(a => a.id === j.activeAppId)) {
            this.activeAppId = j.activeAppId;
          }
        }
      }
    } catch {}
  }

  saveConfig({ host, port } = {}) {
    if (host !== undefined) {
      const cleaned = String(host || '').trim();
      if (cleaned && !isValidLanHost(cleaned, this.allowLoopback)) {
        throw new Error('Enter your Peloton tablet Wi-Fi IPv4 address (e.g. 192.168.10.55).');
      }
      this.host = cleaned;
    }
    if (port !== undefined && port !== null && port !== '') {
      const p = Number(port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new Error('Port must be between 1 and 65535 (default 5555).');
      }
      this.port = p;
    }
    fs.mkdirSync(this.vault.persistDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      version: 1,
      host: this.host,
      port: this.port,
      activeAppId: this.activeAppId,
      updatedAt: new Date().toISOString()
    }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
  }

  isConfigured() {
    this._loadConfig();
    return Boolean(this.host && isValidLanHost(this.host, this.allowLoopback));
  }

  getStatus() {
    this._loadConfig();
    return {
      configured: this.isConfigured(),
      host: this.host,
      port: this.port,
      online: this.online,
      authorized: this.authorized,
      screenAwake: this.screenAwake,
      activeAppId: this.activeAppId,
      lastError: this.lastError,
      apps: PELOTON_APPS.map(a => ({ id: a.id, name: a.name, tileName: a.tileName, inputId: a.inputId }))
    };
  }

  enableUsbTcpip(port = 5555) {
    const adbBin = resolveSystemAdbBinary();
    if (!adbBin) {
      throw new Error('System adb binary not found on PATH. Install Android Platform-Tools (`winget install Google.PlatformTools` on Windows or `brew install android-platform-tools` on macOS), plug in USB-C once, and run: adb tcpip 5555');
    }
    const out = execFileSync(adbBin, ['tcpip', String(port)], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true
    });
    return String(out || '').trim() || `Switched USB-connected Peloton tablet to TCP port ${port}.`;
  }

  async _openPlatformToolsStream(serviceStr, authTimeoutMs, streamTimeoutMs, onData, signal) {
    const adb = resolveSystemAdbBinary();
    if (!adb) {
      throw new Error('Install Google Android Platform-Tools on the Homebridge host and pair that host with Peloton Wireless debugging.');
    }

    const endpoint = `${this.host}:${this.port}`;
    const connectionOptions = {
      timeout: authTimeoutMs, windowsHide: true, signal, encoding: 'utf8'
    };
    const connection = await execFileAsync(adb, ['connect', endpoint], connectionOptions);
    try {
      const { stdout } = await execFileAsync(adb, ['-s', endpoint, 'get-state'], connectionOptions);
      if (stdout.trim() !== 'device') throw new Error(stdout.trim());
    } catch (error) {
      if (signal?.aborted) throw error;
      const detail = connection.stdout.trim() || error.message;
      throw new Error(`Peloton ADB is unavailable at ${endpoint}. Check the current IP address & Port on the tablet's Wireless debugging page and reconnect. ADB: ${detail}`);
    }
    const separator = serviceStr.indexOf(':');
    const subcommand = serviceStr.startsWith('exec:') ? 'exec-out' : 'shell';
    const args = ['-s', endpoint, subcommand, serviceStr.slice(separator + 1)];
    const options = { timeout: streamTimeoutMs, windowsHide: true, signal };

    if (!onData) {
      const { stdout } = await execFileAsync(adb, args, {
        ...options, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024
      });
      return stdout;
    }

    return new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(streamTimeoutMs);
      const streamSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const child = spawn(adb, args, {
        windowsHide: true, signal: streamSignal, stdio: ['ignore', 'pipe', 'pipe']
      });
      let diagnostic = '';
      child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1000); });
      child.stdout.on('data', chunk => {
        if (!onData(chunk)) child.kill();
      });
      child.once('error', reject);
      child.once('close', code => {
        if (code === 0) resolve(Buffer.alloc(0));
        else reject(new Error(`ADB screen capture ended (exit ${code}): ${diagnostic.trim()}`));
      });
    });
  }

  async _openAdbStream(serviceStr, { authTimeoutMs = 20_000, streamTimeoutMs = 10_000, onData = null, signal } = {}) {
    if (!this.isConfigured()) {
      throw new Error('Peloton tablet Wi-Fi IP is not configured yet (set it at http://localhost:48003/pair).');
    }
    // Android Wireless debugging uses a paired TLS session on its assigned port.
    // Port 5555 is the plugin's existing USB-enabled TCP mode.
    if (this.port !== 5555) {
      try {
        const output = await this._openPlatformToolsStream(serviceStr, authTimeoutMs, streamTimeoutMs, onData, signal);
        this.online = true;
        this.authorized = true;
        this.lastError = null;
        return output;
      } catch (error) {
        if (!signal?.aborted && /ADB is unavailable|adb: device .*not found|device offline/i.test(error.message)) {
          this.online = false;
          this.authorized = false;
          this.lastError = error.message;
        }
        throw error;
      }
    }

    const keys = this.keyStore.getOrCreateKeyPair();

    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      let buf = Buffer.alloc(0);
      let connected = false;
      let sentSignature = false;
      let localId = 1;
      let remoteId = 0;
      const chunks = [];
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
      };
      const fail = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const succeed = outBuf => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outBuf);
      };

      let timer = setTimeout(() => fail(new Error('Timed out connecting to Peloton ADB (check IP & tap Allow on Peloton screen if prompted).')), authTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      sock.once('error', err => {
        this.online = false;
        this.lastError = err.message || String(err);
        fail(err);
      });

      sock.once('close', () => {
        if (!settled) {
          if (connected) succeed(Buffer.concat(chunks));
          else fail(new Error('Peloton ADB socket closed before handshake completed.'));
        }
      });

      sock.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        let parsed;
        try {
          parsed = parseAdbFrames(buf);
        } catch (err) {
          return fail(err);
        }
        buf = parsed.remaining;

        for (const frame of parsed.frames) {
          if (frame.command === CMD_AUTH && frame.arg0 === ADB_AUTH_TOKEN) {
            this.online = true;
            if (!sentSignature) {
              sentSignature = true;
              const sig = signAdbAuthToken(keys.privateKeyPem, frame.data);
              sock.write(buildAdbFrame(CMD_AUTH, ADB_AUTH_SIGNATURE, 0, sig));
            } else {
              this.authorized = false;
              this.lastError = 'Tap "Always allow from this computer" -> Allow on your Peloton screen.';
              const pubBuf = Buffer.from(keys.adbPublicKey + '\0', 'utf8');
              sock.write(buildAdbFrame(CMD_AUTH, ADB_AUTH_RSAPUBLICKEY, 0, pubBuf));
            }
          } else if (frame.command === CMD_CNXN) {
            connected = true;
            this.online = true;
            this.authorized = true;
            this.lastError = null;
            clearTimeout(timer);
            if (streamTimeoutMs > 0) {
              timer = setTimeout(() => succeed(Buffer.concat(chunks)), streamTimeoutMs);
              if (typeof timer.unref === 'function') timer.unref();
            }
            const openPayload = Buffer.from(`${serviceStr}\0`, 'utf8');
            sock.write(buildAdbFrame(CMD_OPEN, localId, 0, openPayload));
          } else if (frame.command === CMD_OKAY && connected) {
            if (!remoteId) remoteId = frame.arg0;
          } else if (frame.command === CMD_WRTE && connected) {
            if (!remoteId) remoteId = frame.arg0;
            if (onData) {
              const keepGoing = onData(frame.data);
              if (keepGoing === false) {
                sock.write(buildAdbFrame(CMD_CLSE, localId, remoteId));
                return succeed(Buffer.alloc(0));
              }
            } else {
              chunks.push(Buffer.from(frame.data));
            }
            sock.write(buildAdbFrame(CMD_OKAY, localId, remoteId));
          } else if (frame.command === CMD_CLSE && connected) {
            return succeed(Buffer.concat(chunks));
          }
        }
      });

      sock.connect(this.port, this.host, () => {
        const banner = Buffer.from('host::features=shell_v2,cmd\0', 'utf8');
        sock.write(buildAdbFrame(CMD_CNXN, ADB_VERSION, ADB_MAXDATA, banner));
      });
    });
  }

  async runShell(cmd, timeoutMs = 8000) {
    const out = await this._openAdbStream(`shell:${cmd}`, {
      authTimeoutMs: 18_000,
      streamTimeoutMs: timeoutMs
    });
    return out.toString('utf8');
  }

  async captureScreenshotPng() {
    const raw = await this._openAdbStream('exec:screencap -p', {
      authTimeoutMs: 8000,
      streamTimeoutMs: 7000
    });
    if (raw.length > 100 && raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4e && raw[3] === 0x47) {
      return raw;
    }
    throw new Error('Peloton screencap did not return a valid PNG frame.');
  }

  streamLiveH264ToWritable(writableStdin, maxDurationMs = 175_000) {
    let closed = false;
    const abort = new AbortController();
    const promise = this._openAdbStream(
      'exec:screenrecord --time-limit 170 --bit-rate 2500000 --size 1280x720 --output-format=h264 -',
      {
        authTimeoutMs: 7000,
        streamTimeoutMs: maxDurationMs,
        signal: abort.signal,
        onData: chunk => {
          if (closed || !writableStdin || !writableStdin.writable) return false;
          try { writableStdin.write(chunk); } catch { return false; }
          return true;
        }
      }
    );

    return {
      promise,
      stop() {
        closed = true;
        abort.abort();
      }
    };
  }

  async refreshScreenStatus() {
    if (!this.isConfigured()) {
      this.online = false;
      return this.getStatus();
    }
    try {
      const out = await this.runShell('dumpsys power | grep -E "mWakefulness=|Display Power"; dumpsys window windows | grep -E "mCurrentFocus|mFocusedApp"; pm list packages', 6500);
      this.screenAwake = /mWakefulness=Awake|Display Power: state=ON/i.test(out);
      const pkgs = new Set();
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^package:([A-Za-z0-9._-]+)$/);
        if (m) pkgs.add(m[1]);
      }
      if (pkgs.size) this.installedPackages = pkgs;

      const focusLines = out.split(/\r?\n/).filter(l => /mCurrentFocus|mFocusedApp/i.test(l)).join(' ');
      for (const app of PELOTON_APPS) {
        if (app.packages.some(p => focusLines.includes(p))) {
          this.activeAppId = app.id;
          break;
        }
      }
    } catch (err) {
      this.online = false;
      this.lastError = err.message || String(err);
    }
    return this.getStatus();
  }

  async sendKey(keyName) {
    const code = KEYEVENTS[keyName] || keyName;
    if (!/^KEYCODE_[A-Z0-9_]+$/.test(code)) {
      throw new Error(`Unsupported keycode: ${keyName}`);
    }
    await this.runShell(`input keyevent ${code}`, 5000);
    if (keyName === 'WAKE') this.screenAwake = true;
    if (keyName === 'SLEEP') this.screenAwake = false;
    return true;
  }

  async setScreenPower(awake) {
    await this.sendKey(awake ? 'WAKE' : 'SLEEP');
    this.screenAwake = Boolean(awake);
    return this.screenAwake;
  }

  async launchApp(appId) {
    const app = PELOTON_APPS.find(a => a.id === appId);
    if (!app) throw new Error(`Unknown Peloton app: ${appId}`);

    if (app.website || app.id === 'netflix') {
      await this.setScreenPower(true);
      await this.runShell('wm dismiss-keyguard >/dev/null 2>&1 || true', 5000);

      const commands = app.website
        ? [`am start -W -a android.intent.action.VIEW -d "${app.website}"`]
        : app.packages.map(pkg =>
          `am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`
        );
      const failures = [];
      for (const command of commands) {
        const output = await this.runShell(`${command} 2>&1; printf '\\nHomebridge launch exit: %s\\n' "$?"`, 12000);
        const result = output.replace(/\s*Homebridge launch exit: \d+\s*$/, '').trim();
        if (/Homebridge launch exit: 0\s*$/.test(output) &&
            /(?:^|\n)(?:Status: ok|Warning: Activity not started)/i.test(result) &&
            !/(?:^|\n)\s*(?:Error\b|Exception\b|Status: timeout)/i.test(result)) {
          this.activeAppId = app.id;
          try { this.saveConfig({}); } catch {}
          return app;
        }
        failures.push(result || 'Android returned no launch status');
      }
      throw new Error(`Peloton could not open ${app.name}: ${failures.join(' / ')}`);
    }

    if (!this.installedPackages.size) {
      try { await this.refreshScreenStatus(); } catch {}
    }

    const matchedPkg = app.packages.find(p => this.installedPackages.has(p)) || app.packages[0];
    const cmds = ['input keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard >/dev/null 2>&1 || true'];

    if (this.installedPackages.size === 0 || this.installedPackages.has(matchedPkg)) {
      cmds.push(`monkey -p ${matchedPkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`);
      if (app.fallbackUrl) {
        cmds[cmds.length - 1] += ` || am start -a android.intent.action.VIEW -d "${app.fallbackUrl}" >/dev/null 2>&1`;
      } else if (app.fallbackKeycode) {
        cmds[cmds.length - 1] += ` || input keyevent ${app.fallbackKeycode}`;
      }
    } else if (app.fallbackUrl) {
      cmds.push(`am start -a android.intent.action.VIEW -d "${app.fallbackUrl}" >/dev/null 2>&1`);
    } else if (app.fallbackKeycode) {
      cmds.push(`input keyevent ${app.fallbackKeycode}`);
    }

    await this.runShell(cmds.join(' ; '), 8000);
    this.screenAwake = true;
    this.activeAppId = app.id;
    try { this.saveConfig({}); } catch {}
    return app;
  }
}

let cachedFallbackSlate = null;
function generateFallbackSlateJpeg(ffmpegBin) {
  if (cachedFallbackSlate) return cachedFallbackSlate;
  try {
    const buf = execFileSync(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#111827:s=1280x720:d=0.1',
      '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'
    ], { timeout: 5000, windowsHide: true });
    if (buf && buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8) {
      cachedFallbackSlate = buf;
      return buf;
    }
  } catch {}
  return Buffer.alloc(0);
}

function reserveLoopbackUdpPort(ipVersion = 'udp4') {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(ipVersion);
    sock.once('error', err => {
      try { sock.close(); } catch {}
      reject(err);
    });
    sock.bind(0, ipVersion === 'udp6' ? '::1' : '127.0.0.1', () => {
      const port = sock.address().port;
      sock.close(() => resolve(port));
    });
  });
}

class PelotonScreenStreamingDelegate {
  constructor({ hap, adb, log = console }) {
    this.hap = hap;
    this.adb = adb;
    this.log = log;
    this.ffmpegBin = resolveFfmpegBinary();
    this.controller = null;
    this.snapshotCache = { buf: null, fetchedAt: 0 };
    this.pendingSessions = new Map();
    this.ongoingSessions = new Map();
  }

  createController() {
    const { CameraController, SRTPCryptoSuites, H264Profile, H264Level } = this.hap;
    this.controller = new CameraController({
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1280, 720, 30],
            [1280, 720, 15],
            [640, 360, 15],
            [320, 240, 15]
          ],
          codec: {
            profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
            levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0]
          }
        },
        audio: false
      }
    });
    return this.controller;
  }

  async _getSnapshotBuffer() {
    const now = Date.now();
    if (this.snapshotCache.buf && (now - this.snapshotCache.fetchedAt) < 4000) {
      return this.snapshotCache.buf;
    }
    if (this.adb.isConfigured()) {
      try {
        const png = await this.adb.captureScreenshotPng();
        const jpg = execFileSync(this.ffmpegBin, [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'png_pipe', '-i', 'pipe:0',
          '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2',
          '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'
        ], { input: png, timeout: 5000, windowsHide: true });
        if (jpg && jpg.length > 100) {
          this.snapshotCache = { buf: jpg, fetchedAt: now };
          return jpg;
        }
      } catch {}
    }
    return this.snapshotCache.buf || generateFallbackSlateJpeg(this.ffmpegBin);
  }

  handleSnapshotRequest(_req, callback) {
    this._getSnapshotBuffer()
      .then(buf => callback(null, buf))
      .catch(() => callback(null, generateFallbackSlateJpeg(this.ffmpegBin)));
  }

  async prepareStream(request, callback) {
    try {
      const ipv6 = request.addressVersion === 'ipv6';
      const videoReturnPort = await reserveLoopbackUdpPort(ipv6 ? 'udp6' : 'udp4');
      const videoSsrc = this.hap.CameraController.generateSynchronisationSource();
      this.pendingSessions.set(request.sessionID, {
        address: request.targetAddress,
        videoPort: request.video.port,
        videoReturnPort,
        videoSRTP: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
        videoSSRC: videoSsrc
      });
      callback(null, {
        video: {
          port: videoReturnPort,
          ssrc: videoSsrc,
          srtp_key: request.video.srtp_key,
          srtp_salt: request.video.srtp_salt
        }
      });
    } catch (err) {
      callback(err);
    }
  }

  handleStreamRequest(request, callback) {
    const sessionId = request.sessionID;
    if (request.type === this.hap.StreamRequestTypes.STOP) {
      this.pendingSessions.delete(sessionId);
      this._stopSession(sessionId);
      callback();
      return;
    }
    if (request.type === this.hap.StreamRequestTypes.RECONFIGURE) {
      callback();
      return;
    }
    if (request.type === this.hap.StreamRequestTypes.START) {
      const pending = this.pendingSessions.get(sessionId);
      this.pendingSessions.delete(sessionId);
      if (!pending) return callback(new Error('Unknown stream session'));
      callback();
      this._startLiveStream(sessionId, pending, request.video).catch(error => {
        this.log.warn(`[Peloton] Live stream setup failed: ${error.message}`);
        this._stopSession(sessionId);
      });
    }
  }

  async _startLiveStream(sessionId, pending, videoReq) {
    const width = Math.min(1280, Number(videoReq?.width) || 1280);
    const height = Math.min(720, Number(videoReq?.height) || 720);
    const fps = Math.min(30, Math.max(10, Number(videoReq?.fps) || 24));
    const maxBitrate = Math.max(299, Number(videoReq?.max_bit_rate) || 1500);
    const pt = Number(videoReq?.pt) || 99;
    const mtu = Number(videoReq?.mtu) || 1316;
    const srtpParams = pending.videoSRTP.toString('base64');
    const targetAddress = net.isIPv6(pending.address) ? `[${pending.address}]` : pending.address;
    const targetUrl = `srtp://${targetAddress}:${pending.videoPort}?rtcpport=${pending.videoPort}&localrtpport=${pending.videoReturnPort}&pkt_size=${mtu}`;

    const outArgs = [
      '-an', '-sn', '-dn',
      '-codec:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-profile:v', 'baseline', '-level:v', '3.1',
      '-preset', 'ultrafast', '-tune', 'zerolatency', '-bf', '0',
      '-vf', `scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
      '-r', String(fps), '-b:v', `${maxBitrate}k`, '-maxrate', `${maxBitrate}k`, '-bufsize', `${maxBitrate * 2}k`,
      '-g', String(fps * 2), '-payload_type', String(pt), '-ssrc', String(pending.videoSSRC),
      '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', srtpParams,
      targetUrl
    ];

    const record = { adbStream: null, ffmpeg: null, snapshotInterval: null };
    this.ongoingSessions.set(sessionId, record);

    const configured = this.adb.isConfigured();
    const isCurrent = () => this.ongoingSessions.get(sessionId) === record;

    const startEncoder = (useSnapshots) => {
      const inputArgs = useSnapshots
        ? ['-probesize', '32768', '-analyzeduration', '200000', '-f', 'image2pipe', '-framerate', '2', '-vcodec', configured ? 'png' : 'mjpeg', '-i', 'pipe:0']
        : ['-probesize', '32768', '-analyzeduration', '200000', '-f', 'h264', '-i', 'pipe:0'];
      const ff = spawn(this.ffmpegBin, [
        '-hide_banner', '-loglevel', 'error', '-stats_period', '0.25',
        '-progress', 'pipe:1', ...inputArgs, ...outArgs
      ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      record.ffmpeg = ff;
      let diagnostic = '';
      const isActive = () => isCurrent() && record.ffmpeg === ff;
      const fail = message => {
        if (!isActive()) return;
        this.log.warn(`[Peloton] Live stream: ${message}`);
        this._stopSession(sessionId);
      };
      ff.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000); });
      ff.stdin.on('error', () => {});
      ff.once('error', error => fail(`FFmpeg could not start: ${error.message}`));

      let encodedVideo = false;
      let progress = '';
      ff.stdout.setEncoding('utf8');
      ff.stdout.on('data', chunk => {
        progress += chunk;
        const lines = progress.split('\n');
        progress = lines.pop();
        if (lines.some(line => /^frame=\s*[1-9]/.test(line))) {
          encodedVideo = true;
          if (isActive()) clearTimeout(record.startupTimer);
        }
      });

      const fallback = reason => {
        if (!isActive() || useSnapshots || encodedVideo) return false;
        this.log.warn(`[Peloton] Live stream: ${reason}. Switching to screen snapshots.`);
        clearTimeout(record.startupTimer);
        record.adbStream?.stop();
        record.adbStream = null;
        ff.kill();
        startEncoder(true);
        return true;
      };

      ff.once('close', code => {
        if (!isActive()) return;
        const detail = diagnostic.replaceAll(srtpParams, '[redacted]').trim();
        const message = `FFmpeg ended (exit ${code})${detail ? ': ' + detail : ''}`;
        if (!fallback(message)) fail(message);
      });

      if (!useSnapshots) {
        record.startupTimer = setTimeout(() => fallback('ADB video did not start in time'), 3000);
        record.startupTimer.unref();
        record.adbStream = this.adb.streamLiveH264ToWritable(ff.stdin, 175_000);
        record.adbStream.promise.then(
          () => { if (!fallback('ADB screen recording ended')) fail('ADB screen recording ended'); },
          error => { if (!fallback(`ADB screen recording failed: ${error.message}`)) fail(error.message); }
        );
        return;
      }

      const pushFrame = async () => {
        if (!isActive()) return;
        try {
          const frame = configured
            ? await this.adb.captureScreenshotPng()
            : await this._getSnapshotBuffer();
          if (!isActive()) return;
          if (!frame.length) throw new Error('No screen image available');
          ff.stdin.write(frame, error => {
            if (error) return fail(error.message);
            if (isActive()) record.snapshotInterval = setTimeout(pushFrame, 500);
          });
        } catch (error) {
          fail(`Screen snapshot failed: ${error.message}`);
        }
      };
      void pushFrame();
    };

    startEncoder(!configured);
  }

  _stopSession(sessionId) {
    const rec = this.ongoingSessions.get(sessionId);
    if (!rec) return;
    this.ongoingSessions.delete(sessionId);
    clearTimeout(rec.startupTimer);
    clearTimeout(rec.snapshotInterval);
    if (rec.adbStream) {
      try { rec.adbStream.stop(); } catch {}
    }
    if (rec.ffmpeg) {
      try { rec.ffmpeg.stdin?.end(); } catch {}
      try { rec.ffmpeg.kill('SIGKILL'); } catch {}
    }
  }
}

module.exports = {
  AdbKeyStore,
  KEYEVENTS,
  PELOTON_APPS,
  PelotonAdbController,
  PelotonScreenStreamingDelegate,
  buildAdbFrame,
  computeAdbChecksum,
  encodeAndroidRsaPublicKey,
  isValidLanHost,
  parseAdbFrames,
  signAdbAuthToken
};
