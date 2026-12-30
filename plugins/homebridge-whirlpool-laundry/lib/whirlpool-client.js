'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BACKENDS = {
  US: {
    baseUrl: 'https://api.whrcloud.com',
    awsRegion: 'us-east-2',
    brands: {
      whirlpool: {
        brandHeader: 'Whirlpool',
        clientId: 'whirlpool_android_v2',
        clientSecret: 'rMVCgnKKhIjoorcRa7cpckh5irsomybd4tM9Ir3QxJxQZlzgWSeWpkkxmsRg1PL-'
      },
      maytag: {
        brandHeader: 'Maytag',
        clientId: 'maytag_android_v2',
        clientSecret: 'ULTqdvvqK0O9XcSLO3nA2tJDTLFKxdaaeKrimPYdXvnLX_yUtPhxovESldBId0Tf'
      },
      kitchenaid: {
        brandHeader: 'KitchenAid',
        clientId: 'kitchenaid_android_v2',
        clientSecret: 'jd15ExiJdEt8UgLWBslwkzkQkmRGCR9lVSgeaqcPmFZQc9pgxtpjmaPSw3g-aRXG'
      }
    }
  },
  EU: {
    baseUrl: 'https://prod-api.whrcloud.eu',
    awsRegion: 'us-east-2',
    brands: {
      whirlpool: {
        brandHeader: 'Whirlpool',
        clientId: 'whirlpool_emea_android_v2',
        clientSecret: '90_3TBRfXfcdCYJj6L5BThEqOBZNkEchrTPT7loqm0gBS_tyeFIIEv47mmYTZkb6'
      },
      kitchenaid: {
        brandHeader: 'KitchenAid',
        clientId: 'kitchenaid_android_stg',
        clientSecret: 'Dn-ukFAFoSWOnB9nVm7Y2DDj4Gs9Bocm6aOkhy0mdNGBj5RcoLkRfCXujuxpKrqF2w15sl1tI45JXwK5Zi4saw'
      }
    }
  }
};

const HTTP_MACHINE_STATES = {
  '0': 'standby',
  '1': 'setting',
  '2': 'delay',
  '3': 'delay_paused',
  '4': 'smart_delay',
  '5': 'smart_grid_pause',
  '6': 'paused',
  '7': 'running',
  '8': 'running_post',
  '9': 'exception',
  '10': 'complete',
  '11': 'power_failure',
  '17': 'error',
  '18': 'init',
  '19': 'cancelled'
};

const AWS_MACHINE_STATES = {
  standby: 'standby',
  programming: 'setting',
  running: 'running',
  paused: 'paused',
  end: 'complete'
};

const MQTT_ENDPOINT = 'wt.applianceconnect.net';

function resolveMqttModule() {
  const candidates = ['mqtt'];
  if (process.env.UIX_CUSTOM_PLUGIN_PATH) {
    candidates.unshift(
      path.join(process.env.UIX_CUSTOM_PLUGIN_PATH, 'mqtt'),
      path.join(process.env.UIX_CUSTOM_PLUGIN_PATH, 'homebridge-dyson-pure-cool', 'node_modules', 'mqtt')
    );
  }
  candidates.push(
    path.resolve(__dirname, '..', '..', '..', 'mqtt'),
    path.resolve(__dirname, '..', '..', '..', 'homebridge-dyson-pure-cool', 'node_modules', 'mqtt')
  );
  for (const cand of candidates) {
    try {
      return require(cand);
    } catch {}
  }
  return null;
}

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function formatAmzDates(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8)
  };
}

function getSigV4Key(secretKey, dateStamp, region, service) {
  const kDate = hmacSha256(Buffer.from('AWS4' + secretKey, 'utf8'), dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function createSignedHeaders({ accessKey, secretKey, sessionToken, method = 'GET', host, uri, region = 'us-east-2', queryParams = null, service = 'iot', payload = '' }, now = new Date()) {
  const { amzDate, dateStamp } = formatAmzDates(now);
  const canonicalQuerystring = queryParams
    ? Object.keys(queryParams).sort().map(k => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`).join('&')
    : '';
  const canonicalHeaders = `host:${host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-date';
  const payloadHash = sha256Hex(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8'));
  const canonicalRequest = [
    method,
    uri,
    canonicalQuerystring,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8'))
  ].join('\n');

  const signingKey = getSigV4Key(secretKey, dateStamp, region, service);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  return {
    Host: host,
    'X-Amz-Date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'X-Amz-Security-Token': sessionToken
  };
}

function createSignedMqttUrl({ accessKey, secretKey, sessionToken, host = MQTT_ENDPOINT, region = 'us-east-2', service = 'iotdata' }, now = new Date()) {
  const { amzDate, dateStamp } = formatAmzDates(now);
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const signedHeaders = 'host';
  const queryParams = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-SignedHeaders': signedHeaders
  };
  const canonicalQuerystring = Object.keys(queryParams).sort().map(k => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`).join('&');
  const canonicalUri = '/mqtt';
  const canonicalHeaders = `host:${host}\n`;
  const payloadHash = sha256Hex(Buffer.alloc(0));
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuerystring,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8'))
  ].join('\n');

  const signingKey = getSigV4Key(secretKey, dateStamp, region, service);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  let url = `wss://${host}${canonicalUri}?${canonicalQuerystring}&X-Amz-Signature=${signature}`;
  if (sessionToken) {
    url += `&X-Amz-Security-Token=${encodeRfc3986(sessionToken)}`;
  }
  return url;
}

class EncryptedVault {
  constructor(persistDir) {
    this.persistDir = persistDir;
    this.keyPath = path.join(persistDir, 'vault.key');
    this.sessionPath = path.join(persistDir, 'session.enc.json');
  }

  _ensureDir() {
    fs.mkdirSync(this.persistDir, { recursive: true, mode: 0o700 });
  }

  _getOrCreateKey() {
    this._ensureDir();
    if (fs.existsSync(this.keyPath)) {
      const raw = fs.readFileSync(this.keyPath, 'utf8').trim();
      const buf = Buffer.from(raw, 'hex');
      if (buf.length === 32) return buf;
    }
    const key = crypto.randomBytes(32);
    const tmp = `${this.keyPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, key.toString('hex') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.keyPath);
    try { fs.chmodSync(this.keyPath, 0o600); } catch {}
    return key;
  }

  save(data) {
    const key = this._getOrCreateKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: encrypted.toString('base64'),
      savedAt: new Date().toISOString()
    };
    const tmp = `${this.sessionPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.sessionPath);
    try { fs.chmodSync(this.sessionPath, 0o600); } catch {}
  }

  load() {
    if (!fs.existsSync(this.sessionPath) || !fs.existsSync(this.keyPath)) return null;
    try {
      const key = this._getOrCreateKey();
      const env = JSON.parse(fs.readFileSync(this.sessionPath, 'utf8'));
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(env.ct, 'base64')),
        decipher.final()
      ]);
      return JSON.parse(plain.toString('utf8'));
    } catch {
      return null;
    }
  }

  clear() {
    try { if (fs.existsSync(this.sessionPath)) fs.unlinkSync(this.sessionPath); } catch {}
  }
}

function deepMerge(base, update) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(update || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parseHttpLaundryState(kind, rawData) {
  const attrs = rawData?.attributes || {};
  const getVal = key => (attrs[key] && attrs[key].value !== undefined ? String(attrs[key].value) : null);
  const toBool = v => (v === null ? null : v === '1');
  const toInt = v => {
    if (v === null) return null;
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  };

  const online = toBool(getVal('Online'));
  const rawState = getVal('Cavity_CycleStatusMachineState');
  const machineState = rawState !== null ? (HTTP_MACHINE_STATES[rawState] || 'unknown') : 'standby';
  const doorOpen = toBool(getVal('Cavity_OpStatusDoorOpen'));
  const timeRemainingSec = toInt(getVal('Cavity_TimeStatusEstTimeRemaining'));

  let phase = 'idle';
  if (kind === 'washer') {
    const phases = [
      ['sensing', 'WashCavity_CycleStatusSensing'],
      ['filling', 'WashCavity_CycleStatusFilling'],
      ['soaking', 'WashCavity_CycleStatusSoaking'],
      ['washing', 'WashCavity_CycleStatusWashing'],
      ['rinsing', 'WashCavity_CycleStatusRinsing'],
      ['spinning', 'WashCavity_CycleStatusSpinning']
    ];
    for (const [label, key] of phases) {
      if (toBool(getVal(key))) { phase = label; break; }
    }
  } else {
    const phases = [
      ['sensing', 'DryCavity_CycleStatusSensing'],
      ['drying', 'DryCavity_CycleStatusDrying'],
      ['steaming', 'DryCavity_CycleStatusSteaming'],
      ['coolDown', 'DryCavity_CycleStatusCoolDown'],
      ['staticReduce', 'DryCavity_CycleStatusStaticReduce']
    ];
    for (const [label, key] of phases) {
      if (toBool(getVal(key))) { phase = label; break; }
    }
  }

  const isRunning = machineState === 'running' || machineState === 'running_post';
  const isPaused = machineState === 'paused' || machineState === 'delay_paused';
  const isComplete = machineState === 'complete';
  const drumLightAttr = kind === 'dryer' ? getVal('Cavity_DisplaySetDrumLightOn') : null;

  return {
    online: online !== false,
    machineState,
    phase: isRunning ? (phase === 'idle' ? (kind === 'washer' ? 'washing' : 'drying') : phase) : machineState,
    isRunning,
    isPaused,
    isComplete,
    timeRemainingSec: isRunning || isPaused ? Math.max(0, timeRemainingSec || 0) : 0,
    doorOpen: Boolean(doorOpen),
    supportsDrumLight: drumLightAttr !== null,
    drumLightOn: drumLightAttr === '1'
  };
}

function parseAwsLaundryState(kind, stateDict, onlineFlag = true, nowSec = Math.floor(Date.now() / 1000)) {
  const section = stateDict?.[kind] || {};
  const rawAppState = typeof section.applianceState === 'string' ? section.applianceState : null;
  const machineState = rawAppState ? (AWS_MACHINE_STATES[rawAppState] || 'unknown') : 'standby';
  const currentPhase = typeof section.currentPhase === 'string' && section.currentPhase ? section.currentPhase : '';
  const doorOpen = section.doorStatus === 'open';

  let timeRemainingSec = 0;
  const ct = section.cycleTime || {};
  const timeComplete = Number(ct.timeComplete);
  if (ct.state === 'running' && Number.isFinite(timeComplete) && timeComplete > 0) {
    timeRemainingSec = Math.max(0, Math.round(timeComplete - nowSec));
  } else if (ct.state === 'paused' && Number.isFinite(timeComplete) && Number.isFinite(Number(ct.timePaused)) && Number(ct.timePaused) > 0) {
    timeRemainingSec = Math.max(0, Math.round(timeComplete - Number(ct.timePaused)));
  }

  const isRunning = machineState === 'running';
  const isPaused = machineState === 'paused';
  const isComplete = machineState === 'complete';
  const hasDrumLight = kind === 'dryer' && typeof section.drumLight === 'boolean';

  return {
    online: onlineFlag !== false,
    machineState,
    phase: currentPhase || machineState,
    isRunning,
    isPaused,
    isComplete,
    timeRemainingSec: isRunning || isPaused ? timeRemainingSec : 0,
    doorOpen,
    supportsDrumLight: hasDrumLight,
    drumLightOn: hasDrumLight ? Boolean(section.drumLight) : false
  };
}

function classifyHttpAppliance(appliance, dataModel) {
  const kinds = new Set();
  const personality = dataModel?.personality?.capability;
  if (Array.isArray(personality)) {
    for (const entry of personality) {
      const cap = entry?.Capability;
      if (cap && typeof cap === 'object') {
        if ('WashCavity' in cap) kinds.add('washer');
        if ('DryCavity' in cap) kinds.add('dryer');
      }
    }
  }
  if (!kinds.size) {
    const dmKey = String(appliance?.DATA_MODEL_KEY || '').toLowerCase();
    const cat = String(appliance?.CATEGORY_NAME || '').toLowerCase();
    if (dmKey.includes('washer') || cat.includes('washer')) kinds.add('washer');
    if (dmKey.includes('dryer') || cat.includes('dryer')) kinds.add('dryer');
  }
  return Array.from(kinds);
}

function classifyAwsCapability(rawCapabilities) {
  const kinds = new Set();
  const cavities = rawCapabilities?.cavities;
  if (cavities && typeof cavities === 'object') {
    if (cavities.washer && typeof cavities.washer === 'object') kinds.add('washer');
    if (cavities.dryer && typeof cavities.dryer === 'object') kinds.add('dryer');
  }
  return Array.from(kinds);
}

class WhirlpoolClient {
  constructor({ persistDir, brand = 'whirlpool', region = 'US', log = console, fetchImpl = globalThis.fetch }) {
    this.vault = new EncryptedVault(persistDir);
    this.brand = String(brand || 'whirlpool').toLowerCase();
    this.region = String(region || 'US').toUpperCase() === 'EU' ? 'EU' : 'US';
    this.log = log;
    this.fetch = fetchImpl;
    this.session = null;
    this.awsCreds = null;
    this.cognitoIdentityId = null;
    this.cognitoToken = null;
    this.mqttClient = null;
    this.mqttClientId = null;
    this.mqttSuffix = crypto.randomBytes(8).toString('hex');
    this.pendingCapabilities = new Map();
    this.capabilityCache = new Map();
    this.appliances = new Map(); // key: `${said}:${kind}`
    this.awsRawState = new Map(); // key: said -> merged state
    this.awsOnline = new Map(); // key: said -> boolean
    this.onStateChange = null;
  }

  getBackend() {
    const reg = BACKENDS[this.region] || BACKENDS.US;
    const brandCfg = reg.brands[this.brand] || reg.brands.whirlpool;
    return { baseUrl: reg.baseUrl, awsRegion: reg.awsRegion, ...brandCfg };
  }

  loadSavedSession() {
    const saved = this.vault.load();
    if (!saved) return false;
    if (saved.brand) this.brand = String(saved.brand).toLowerCase();
    if (saved.region) this.region = String(saved.region).toUpperCase() === 'EU' ? 'EU' : 'US';
    this.session = saved;
    return Boolean(saved.accessToken || saved.refreshToken || (saved.email && saved.password));
  }

  hasCredentials() {
    if (!this.session) this.loadSavedSession();
    return Boolean(this.session && (this.session.accessToken || this.session.refreshToken || (this.session.email && this.session.password)));
  }

  getAccountSummary() {
    if (!this.session) this.loadSavedSession();
    if (!this.session) return null;
    const email = String(this.session.email || '');
    const masked = email.includes('@')
      ? email[0] + '***@' + email.split('@')[1]
      : (email ? '***' : null);
    return {
      emailMasked: masked,
      brand: this.brand,
      region: this.region,
      accountId: this.session.accountId ? String(this.session.accountId) : null,
      pairedAt: this.session.pairedAt || null
    };
  }

  isAccessTokenValid() {
    return Boolean(
      this.session?.accessToken &&
      Number(this.session.expiresAt || 0) > Date.now() + 60_000
    );
  }

  async authenticateWithCredentials({ email, password, brand, region }) {
    if (brand) this.brand = String(brand).toLowerCase();
    if (region) this.region = String(region).toUpperCase() === 'EU' ? 'EU' : 'US';
    this.session = {
      email: String(email || '').trim(),
      password: String(password || ''),
      brand: this.brand,
      region: this.region,
      pairedAt: new Date().toISOString()
    };
    this.awsCreds = null;
    this.cognitoIdentityId = null;
    this.cognitoToken = null;
    await this.ensureAuthenticated(true);
    this.vault.save(this.session);
    return this.getAccountSummary();
  }

  async ensureAuthenticated(forcePassword = false) {
    if (!forcePassword && this.isAccessTokenValid()) {
      return this.session.accessToken;
    }
    if (!this.session) this.loadSavedSession();
    if (!this.session) throw new Error('Not signed in to Whirlpool.');

    const backend = this.getBackend();
    const tokenUrl = `${backend.baseUrl}/oauth/token`;

    const tryGrant = async params => {
      const body = new URLSearchParams({
        ...params,
        client_id: backend.clientId,
        client_secret: backend.clientSecret
      });
      const res = await this.fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'okhttp/3.12.0'
        },
        body: body.toString(),
        signal: AbortSignal.timeout(25_000)
      });
      if (res.status === 423) {
        throw new Error('Whirlpool account is temporarily locked (HTTP 423). Unlock it in the Whirlpool app first.');
      }
      if (!res.ok) return null;
      return res.json();
    };

    let tokenData = null;
    if (!forcePassword && this.session.refreshToken) {
      tokenData = await tryGrant({
        grant_type: 'refresh_token',
        refresh_token: this.session.refreshToken
      });
    }
    if (!tokenData && this.session.email && this.session.password) {
      tokenData = await tryGrant({
        grant_type: 'password',
        username: this.session.email,
        password: this.session.password
      });
    }
    if (!tokenData || !tokenData.access_token) {
      throw new Error('Whirlpool sign-in failed. Check your email, password, brand, and region.');
    }

    this.session = {
      ...this.session,
      brand: this.brand,
      region: this.region,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || this.session.refreshToken || '',
      expiresAt: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
      accountId: tokenData.accountId || this.session.accountId || ''
    };

    if (!this.session.accountId) {
      const userRes = await this.fetch(`${backend.baseUrl}/api/v1/getUserDetails`, {
        headers: this._apiHeaders(),
        signal: AbortSignal.timeout(20_000)
      });
      if (userRes.ok) {
        const userJson = await userRes.json();
        if (userJson?.accountId) this.session.accountId = String(userJson.accountId);
      }
    }

    this.vault.save(this.session);
    return this.session.accessToken;
  }

  _apiHeaders(extra = {}) {
    return {
      Authorization: `Bearer ${this.session?.accessToken || ''}`,
      'Content-Type': 'application/json',
      'User-Agent': 'okhttp/3.12.0',
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache',
      ...extra
    };
  }

  async discoverAppliances() {
    await this.ensureAuthenticated();
    const discovered = [];

    // 1. HTTP Cloud API discovery (6th Sense & classic connected models)
    try {
      const httpItems = await this._discoverHttpAppliances();
      discovered.push(...httpItems);
    } catch (err) {
      this.log.debug?.(`[Whirlpool] HTTP appliance discovery note: ${err.message || err}`);
    }

    // 2. AWS IoT discovery (newer Whirlpool / Maytag Wi-Fi models)
    try {
      const awsItems = await this._discoverAwsAppliances();
      for (const item of awsItems) {
        if (!discovered.some(d => d.said === item.said && d.kind === item.kind)) {
          discovered.push(item);
        }
      }
    } catch (err) {
      this.log.debug?.(`[Whirlpool] AWS IoT discovery note: ${err.message || err}`);
    }

    if (discovered.length > 0) {
      const activeKeys = new Set(discovered.map(item => `${item.said}:${item.kind}`));
      for (const existingKey of Array.from(this.appliances.keys())) {
        if (!activeKeys.has(existingKey)) {
          this.appliances.delete(existingKey);
        }
      }
    }
    for (const item of discovered) {
      this.appliances.set(`${item.said}:${item.kind}`, item);
    }

    await this.refreshAllStates();
    return Array.from(this.appliances.values());
  }

  async _discoverHttpAppliances() {
    const backend = this.getBackend();
    const accountId = this.session?.accountId;
    const rawList = [];

    if (accountId) {
      const ownedRes = await this.fetch(`${backend.baseUrl}/api/v3/appliance/all/account/${encodeURIComponent(accountId)}`, {
        headers: this._apiHeaders(),
        signal: AbortSignal.timeout(25_000)
      });
      if (ownedRes.ok) {
        const ownedJson = await ownedRes.json();
        const locations = ownedJson?.[accountId] || {};
        for (const loc of Object.values(locations)) {
          if (Array.isArray(loc?.legacyAppliance)) rawList.push(...loc.legacyAppliance);
          if (Array.isArray(loc?.tsAppliance)) rawList.push(...loc.tsAppliance);
        }
      }
    }

    try {
      const sharedRes = await this.fetch(`${backend.baseUrl}/api/v1/share-accounts/appliances`, {
        headers: this._apiHeaders({ 'WP-CLIENT-BRAND': backend.brandHeader }),
        signal: AbortSignal.timeout(15_000)
      });
      if (sharedRes.ok) {
        const sharedJson = await sharedRes.json();
        for (const loc of sharedJson?.sharedAppliances || []) {
          if (Array.isArray(loc?.appliances)) rawList.push(...loc.appliances);
        }
      }
    } catch {}

    const bySaid = new Map();
    for (const a of rawList) {
      if (a?.SAID) bySaid.set(a.SAID, a);
    }
    if (!bySaid.size) return [];

    let dataModels = {};
    try {
      const dmRes = await this.fetch(`${backend.baseUrl}/api/v2/DeviceDataModel`, {
        method: 'POST',
        headers: this._apiHeaders(),
        body: JSON.stringify({ saIdList: Array.from(bySaid.keys()) }),
        signal: AbortSignal.timeout(15_000)
      });
      if (dmRes.ok) {
        const parsed = await dmRes.json();
        if (parsed && typeof parsed === 'object') dataModels = parsed;
      }
    } catch {}

    const results = [];
    for (const [said, app] of bySaid.entries()) {
      const kinds = classifyHttpAppliance(app, dataModels[said]);
      for (const kind of kinds) {
        const baseName = String(app.APPLIANCE_NAME || (kind === 'washer' ? 'Washer' : 'Dryer')).trim();
        const displayName = kinds.length > 1
          ? `${baseName} ${kind === 'washer' ? 'Washer' : 'Dryer'}`
          : baseName;
        results.push({
          id: `${said}:${kind}`,
          said,
          kind,
          backend: 'http',
          name: displayName,
          modelNumber: String(app.MODEL_NO || app.DATA_MODEL_KEY || 'Whirlpool Laundry'),
          serialNumber: String(app.SERIAL || said),
          state: parseHttpLaundryState(kind, {})
        });
      }
    }
    return results;
  }

  async _ensureAwsCredentials() {
    if (this.awsCreds && Number(this.awsCreds.Expiration || 0) * 1000 > Date.now() + 60_000) {
      return this.awsCreds;
    }
    await this.ensureAuthenticated();
    const backend = this.getBackend();
    const idRes = await this.fetch(`${backend.baseUrl}/api/v1/cognito/identityid`, {
      headers: {
        'Accept-Encoding': 'gzip',
        Authorization: `Bearer ${this.session.accessToken}`
      },
      signal: AbortSignal.timeout(20_000)
    });
    if (!idRes.ok) throw new Error(`Cognito identity lookup returned HTTP ${idRes.status}`);
    const idJson = await idRes.json();
    if (!idJson?.identityId || !idJson?.token) throw new Error('Missing Cognito identityId/token');
    this.cognitoIdentityId = idJson.identityId;
    this.cognitoToken = idJson.token;

    const cogRes = await this.fetch(`https://cognito-identity.${backend.awsRegion}.amazonaws.com/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'AWSCognitoIdentityService.GetCredentialsForIdentity',
        'User-Agent': 'okhttp/3.12.0'
      },
      body: JSON.stringify({
        IdentityId: this.cognitoIdentityId,
        Logins: { 'cognito-identity.amazonaws.com': this.cognitoToken }
      }),
      signal: AbortSignal.timeout(20_000)
    });
    if (!cogRes.ok) throw new Error(`AWS Cognito credentials returned HTTP ${cogRes.status}`);
    const cogText = await cogRes.text();
    const cogJson = JSON.parse(cogText);
    if (!cogJson?.Credentials) throw new Error('No AWS Credentials returned');
    this.awsCreds = cogJson.Credentials;
    return this.awsCreds;
  }

  async _ensureAwsMqtt() {
    if (this.mqttClient && this.mqttClient.connected) return true;
    const mqttLib = resolveMqttModule();
    if (!mqttLib) return false;

    const creds = await this._ensureAwsCredentials();
    const backend = this.getBackend();
    this.mqttClientId = `${this.cognitoIdentityId}_${this.mqttSuffix}`;
    const signedUrl = createSignedMqttUrl({
      accessKey: creds.AccessKeyId,
      secretKey: creds.SecretKey,
      sessionToken: creds.SessionToken,
      host: MQTT_ENDPOINT,
      region: backend.awsRegion
    });

    if (this.mqttClient) {
      try { this.mqttClient.end(true); } catch {}
      this.mqttClient = null;
    }

    return new Promise(resolve => {
      let settled = false;
      const done = ok => { if (!settled) { settled = true; resolve(ok); } };
      const client = mqttLib.connect(signedUrl, {
        clientId: this.mqttClientId,
        username: '?SDK=Android&Version=2.75.0',
        protocolId: 'MQTT',
        protocolVersion: 4,
        keepalive: 30,
        reconnectPeriod: 0,
        connectTimeout: 10_000,
        wsOptions: {
          headers: {
            Host: MQTT_ENDPOINT,
            'Sec-WebSocket-Protocol': 'mqtt'
          }
        }
      });

      const timer = setTimeout(() => {
        try { client.end(true); } catch {}
        done(false);
      }, 11_000);
      if (typeof timer.unref === 'function') timer.unref();

      client.on('connect', () => {
        clearTimeout(timer);
        this.mqttClient = client;
        done(true);
      });
      client.on('error', () => {
        clearTimeout(timer);
        done(false);
      });
      client.on('message', (topic, buf) => {
        try {
          const payload = JSON.parse(buf.toString('utf8'));
          this._handleAwsMqttMessage(topic, payload);
        } catch {}
      });
    });
  }

  _handleAwsMqttMessage(topic, payload) {
    const pending = this.pendingCapabilities.get(topic);
    if (pending) {
      this.pendingCapabilities.delete(topic);
      pending(payload);
      return;
    }

    if (topic.startsWith('$aws/events/presence/')) {
      const parts = topic.split('/');
      if (parts.length === 5) {
        const online = parts[3] === 'connected';
        const said = parts[4];
        this.awsOnline.set(said, online);
        this._syncAwsApplianceStates(said);
      }
      return;
    }

    const parts = topic.split('/');
    if (parts.length < 3) return;
    const said = parts[2];
    let statePatch = null;
    if (topic.startsWith('cmd/') && topic.includes('response')) {
      if (payload?.response === 'accepted' && payload.payload && typeof payload.payload === 'object') {
        statePatch = payload.payload;
      }
    } else if (topic.startsWith('dt/') && topic.includes('state/update')) {
      statePatch = payload;
    }
    if (!statePatch) return;

    const merged = deepMerge(this.awsRawState.get(said) || {}, statePatch);
    this.awsRawState.set(said, merged);
    this.awsOnline.set(said, true);
    this._syncAwsApplianceStates(said);
  }

  _syncAwsApplianceStates(said) {
    const raw = this.awsRawState.get(said) || {};
    const online = this.awsOnline.get(said) !== false;
    let changed = false;
    for (const item of this.appliances.values()) {
      if (item.said === said && item.backend === 'awsiot') {
        item.state = parseAwsLaundryState(item.kind, raw, online);
        changed = true;
      }
    }
    if (changed && typeof this.onStateChange === 'function') {
      this.onStateChange();
    }
  }

  async _downloadAwsCapability(said, modelNumber, capPart) {
    if (this.capabilityCache.has(capPart)) return this.capabilityCache.get(capPart);
    if (!this.mqttClient || !this.mqttClient.connected) return null;

    const reqTopic = `api/capability/download/${modelNumber}/${said}`;
    const resTopic = `${reqTopic}/response`;

    const response = await new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingCapabilities.delete(resTopic);
        resolve(null);
      }, 10_000);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingCapabilities.set(resTopic, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.mqttClient.subscribe(resTopic, { qos: 1 }, () => {
        this.mqttClient.publish(reqTopic, JSON.stringify({
          requestId: crypto.randomUUID(),
          capabilityPartNumber: capPart
        }), { qos: 1 });
      });
    });

    try { this.mqttClient.unsubscribe(resTopic); } catch {}
    if (!response) return null;
    if (typeof response.downloadUrl === 'string' && response.downloadUrl.startsWith('http')) {
      const r = await this.fetch(response.downloadUrl, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return null;
      const json = await r.json();
      this.capabilityCache.set(capPart, json);
      return json;
    }
    return response;
  }

  async _discoverAwsAppliances() {
    const creds = await this._ensureAwsCredentials();
    const backend = this.getBackend();
    const host = `iot.${backend.awsRegion}.amazonaws.com`;
    const groupName = String(this.cognitoIdentityId || '').split(':')[1];
    if (!groupName) return [];

    const listUri = `/thing-groups/${encodeRfc3986(groupName)}/things`;
    const listHeaders = createSignedHeaders({
      accessKey: creds.AccessKeyId,
      secretKey: creds.SecretKey,
      sessionToken: creds.SessionToken,
      host,
      uri: listUri,
      region: backend.awsRegion,
      service: 'iot'
    });
    const listRes = await this.fetch(`https://${host}${listUri}`, {
      headers: listHeaders,
      signal: AbortSignal.timeout(20_000)
    });
    if (!listRes.ok) return [];
    const listJson = await listRes.json();
    const thingNames = Array.isArray(listJson?.things) ? listJson.things : [];
    if (!thingNames.length) return [];

    const mqttOk = await this._ensureAwsMqtt();
    const results = [];

    for (const thingName of thingNames) {
      const descUri = `/things/${encodeRfc3986(thingName)}`;
      const descHeaders = createSignedHeaders({
        accessKey: creds.AccessKeyId,
        secretKey: creds.SecretKey,
        sessionToken: creds.SessionToken,
        host,
        uri: descUri,
        region: backend.awsRegion,
        service: 'iot'
      });
      const descRes = await this.fetch(`https://${host}${descUri}`, {
        headers: descHeaders,
        signal: AbortSignal.timeout(15_000)
      });
      if (!descRes.ok) continue;
      const thing = await descRes.json();
      const attrs = thing?.attributes || {};
      const category = String(attrs.Category || '').toLowerCase();
      if (category !== 'laundry') continue;

      let decodedName = thingName;
      if (attrs.Name) {
        try { decodedName = Buffer.from(attrs.Name, 'hex').toString('utf8') || thingName; } catch {}
      }
      const modelNumber = String(thing.thingTypeName || 'Whirlpool Laundry');
      const serialNumber = String(attrs.Serial || thingName);
      let kinds = [];

      if (mqttOk && attrs.CapabilityPartNumber) {
        const cap = await this._downloadAwsCapability(thingName, modelNumber, attrs.CapabilityPartNumber);
        if (cap) kinds = classifyAwsCapability(cap);
      }
      if (!kinds.length) {
        const lower = `${decodedName} ${modelNumber}`.toLowerCase();
        if (lower.includes('dryer') || /^m[eg]d|^w[eg]d|^ymed|^ywed/i.test(modelNumber)) kinds.push('dryer');
        else kinds.push('washer');
      }

      if (mqttOk && this.mqttClientId) {
        for (const t of [
          `cmd/${modelNumber}/${thingName}/response/${this.mqttClientId}`,
          `dt/${modelNumber}/${thingName}/state/update`,
          `$aws/events/presence/connected/${thingName}`,
          `$aws/events/presence/disconnected/${thingName}`
        ]) {
          this.mqttClient.subscribe(t, { qos: 1 });
        }
      }

      for (const kind of kinds) {
        const displayName = kinds.length > 1
          ? `${decodedName} ${kind === 'washer' ? 'Washer' : 'Dryer'}`
          : decodedName;
        results.push({
          id: `${thingName}:${kind}`,
          said: thingName,
          kind,
          backend: 'awsiot',
          name: displayName,
          modelNumber,
          serialNumber,
          state: parseAwsLaundryState(kind, this.awsRawState.get(thingName) || {})
        });
      }
    }

    return results;
  }

  async refreshAllStates() {
    if (!this.appliances.size) return [];
    await this.ensureAuthenticated();
    const backend = this.getBackend();

    const httpSaids = new Set();
    const awsItems = [];
    for (const item of this.appliances.values()) {
      if (item.backend === 'http') httpSaids.add(item.said);
      else if (item.backend === 'awsiot') awsItems.push(item);
    }

    for (const said of httpSaids) {
      try {
        let res = await this.fetch(`${backend.baseUrl}/api/v1/appliance/${encodeURIComponent(said)}`, {
          headers: this._apiHeaders(),
          signal: AbortSignal.timeout(20_000)
        });
        if (res.status === 401) {
          await this.ensureAuthenticated(true);
          res = await this.fetch(`${backend.baseUrl}/api/v1/appliance/${encodeURIComponent(said)}`, {
            headers: this._apiHeaders(),
            signal: AbortSignal.timeout(20_000)
          });
        }
        if (res.ok) {
          const data = await res.json();
          for (const item of this.appliances.values()) {
            if (item.said === said && item.backend === 'http') {
              item.state = parseHttpLaundryState(item.kind, data);
            }
          }
        }
      } catch {}
    }

    if (awsItems.length) {
      const mqttOk = await this._ensureAwsMqtt();
      if (mqttOk && this.mqttClientId) {
        const requestedSaids = new Set();
        for (const item of awsItems) {
          if (requestedSaids.has(item.said)) continue;
          requestedSaids.add(item.said);
          const reqTopic = `cmd/${item.modelNumber}/${item.said}/request/${this.mqttClientId}`;
          this.mqttClient.publish(reqTopic, JSON.stringify({
            requestId: crypto.randomUUID(),
            timestamp: Date.now(),
            payload: { addressee: 'appliance', command: 'getState' }
          }), { qos: 1 });
        }
      }
      for (const item of awsItems) {
        const raw = this.awsRawState.get(item.said);
        if (raw) {
          item.state = parseAwsLaundryState(item.kind, raw, this.awsOnline.get(item.said) !== false);
        }
      }
    }

    if (typeof this.onStateChange === 'function') {
      this.onStateChange();
    }
    return Array.from(this.appliances.values());
  }

  async setDrumLight(said, on) {
    const target = Array.from(this.appliances.values()).find(a => a.said === said && a.kind === 'dryer');
    if (!target) return false;
    await this.ensureAuthenticated();
    if (target.backend === 'http') {
      const backend = this.getBackend();
      const res = await this.fetch(`${backend.baseUrl}/api/v1/appliance/command`, {
        method: 'POST',
        headers: this._apiHeaders(),
        body: JSON.stringify({
          body: { Cavity_DisplaySetDrumLightOn: on ? '1' : '0' },
          header: { said, command: 'setAttributes' }
        }),
        signal: AbortSignal.timeout(20_000)
      });
      if (res.ok) {
        target.state.drumLightOn = Boolean(on);
        return true;
      }
    }
    return false;
  }

  async disconnect() {
    if (this.mqttClient) {
      try { this.mqttClient.end(true); } catch {}
      this.mqttClient = null;
    }
  }

  resetPairing() {
    this.vault.clear();
    this.session = null;
    this.awsCreds = null;
    this.cognitoIdentityId = null;
    this.cognitoToken = null;
    this.appliances.clear();
    this.awsRawState.clear();
    this.awsOnline.clear();
    void this.disconnect();
  }
}

module.exports = {
  BACKENDS,
  EncryptedVault,
  WhirlpoolClient,
  classifyAwsCapability,
  classifyHttpAppliance,
  createSignedHeaders,
  createSignedMqttUrl,
  parseAwsLaundryState,
  parseHttpLaundryState
};
