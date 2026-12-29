'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const AUTH0_DOMAIN = 'https://auth.onepeloton.com';
const AUTH0_CLIENT_ID = 'WVoJxVDdPoFx4RNewvvg6ch2mZ7bwnsM';
const AUTH0_AUDIENCE = 'https://api.onepeloton.com/';
const AUTH0_REDIRECT_URI = 'https://members.onepeloton.com/callback';
const AUTH0_SCOPE = 'offline_access openid peloton-api.members:default';
const AUTH0_CONNECTION = 'pelo-user-password';
const API_BASE = 'https://api.onepeloton.com';
const MAX_ACTIVE_AGE_SEC = 4 * 3600; // Guard against abandoned unclosed sessions older than 4 hours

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
    const pt = Buffer.from(JSON.stringify(data), 'utf8');
    const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
    const tag = cipher.getAuthTag();
    const env = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
      savedAt: new Date().toISOString()
    };
    const tmp = `${this.sessionPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(env, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.sessionPath);
    try { fs.chmodSync(this.sessionPath, 0o600); } catch {}
  }

  load() {
    if (!fs.existsSync(this.keyPath) || !fs.existsSync(this.sessionPath)) return null;
    try {
      const key = Buffer.from(fs.readFileSync(this.keyPath, 'utf8').trim(), 'hex');
      if (key.length !== 32) return null;
      const env = JSON.parse(fs.readFileSync(this.sessionPath, 'utf8'));
      const iv = Buffer.from(String(env.iv || ''), 'base64');
      const tag = Buffer.from(String(env.tag || ''), 'base64');
      const ct = Buffer.from(String(env.ct || ''), 'base64');
      if (iv.length !== 12 || tag.length !== 16) return null;
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
      return JSON.parse(pt.toString('utf8'));
    } catch {
      return null;
    }
  }

  clear() {
    for (const fp of [this.sessionPath, this.keyPath]) {
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
    }
  }
}

function generatePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseHiddenFormInputs(html) {
  const fields = {};
  const actionMatch = String(html || '').match(/<form[^>]+action=["']([^"']+)["']/i);
  const inputRe = /<input[^>]+>/gi;
  let match;
  while ((match = inputRe.exec(String(html || ''))) !== null) {
    const tag = match[0];
    const nameMatch = tag.match(/name=["']([^"']+)["']/i);
    const valMatch = tag.match(/value=["']([^"']*)["']/i);
    if (nameMatch) {
      fields[nameMatch[1]] = decodeHtmlEntities(valMatch ? valMatch[1] : '');
    }
  }
  return {
    action: actionMatch ? decodeHtmlEntities(actionMatch[1]) : '',
    fields
  };
}

function mergeSetCookies(cookieJar, resHeaders) {
  const rawList = typeof resHeaders?.getSetCookie === 'function'
    ? resHeaders.getSetCookie()
    : (resHeaders?.get?.('set-cookie') ? [resHeaders.get('set-cookie')] : []);
  for (const raw of rawList) {
    const first = String(raw || '').split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      cookieJar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
  }
}

function serializeCookieJar(cookieJar) {
  return Array.from(cookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function parseJwtExpMs(jwtStr) {
  try {
    const parts = String(jwtStr || '').split('.');
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload?.exp ? Number(payload.exp) * 1000 : 0;
  } catch {
    return 0;
  }
}

function parsePelotonWorkouts(workoutsPayload, { cyclingOnly = false, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const list = Array.isArray(workoutsPayload?.data)
    ? workoutsPayload.data
    : (Array.isArray(workoutsPayload) ? workoutsPayload : []);

  const filtered = cyclingOnly
    ? list.filter(w => {
        const disc = String(w?.fitness_discipline || w?.ride?.fitness_discipline || '').toLowerCase();
        return disc === 'cycling' || disc === 'bike_bootcamp' || disc === 'caesar';
      })
    : list;

  let active = null;
  for (const w of filtered) {
    const st = String(w?.status || '').toUpperCase();
    const startSec = Number(w?.start_time || w?.created_at || 0);
    const ageOk = !startSec || (nowSec - startSec) <= MAX_ACTIVE_AGE_SEC;
    if ((st === 'IN_PROGRESS' || st === 'ACTIVE') && ageOk) {
      active = w;
      break;
    }
  }

  const ref = active || filtered[0] || list[0] || null;
  if (!ref) {
    return {
      isRunning: false,
      isComplete: false,
      workoutId: null,
      status: 'IDLE',
      discipline: null,
      title: null,
      instructor: null,
      startTimeSec: 0,
      endTimeSec: 0,
      totalOutputKj: 0
    };
  }

  const statusUpper = String(ref.status || '').toUpperCase() || 'UNKNOWN';
  const title = ref.ride?.title || ref.name || ref.title || 'Peloton Workout';
  const instructor = ref.ride?.instructor?.name || ref.instructor_name || null;
  const discipline = String(ref.fitness_discipline || ref.ride?.fitness_discipline || 'cycling').toLowerCase();
  const totalWorkJ = Number(ref.total_work || 0);

  return {
    isRunning: Boolean(active),
    isComplete: !active && statusUpper === 'COMPLETE',
    workoutId: String(ref.id || ''),
    status: active ? 'IN_PROGRESS' : statusUpper,
    discipline,
    title: String(title),
    instructor: instructor ? String(instructor) : null,
    startTimeSec: Number(ref.start_time || ref.created_at || 0),
    endTimeSec: Number(ref.end_time || 0),
    totalOutputKj: totalWorkJ > 0 ? Math.round(totalWorkJ / 1000) : 0
  };
}

class PelotonClient {
  constructor({ persistDir, cyclingOnly = false, fetchFn = globalThis.fetch, log = console } = {}) {
    this.vault = new EncryptedVault(persistDir);
    this.cyclingOnly = Boolean(cyclingOnly);
    this.fetchFn = fetchFn;
    this.log = log;
    this.profile = null;
    this.latestState = parsePelotonWorkouts(null);
    this.onStateChange = null;
  }

  hasCredentials() {
    const saved = this.vault.load();
    return Boolean(saved && (saved.accessToken || saved.refreshToken || saved.sessionId));
  }

  unpair() {
    this.vault.clear();
    this.profile = null;
    this.latestState = parsePelotonWorkouts(null);
  }

  async loginWithPassword(usernameOrEmail, password) {
    const username = String(usernameOrEmail || '').trim();
    const pwd = String(password || '');
    if (!username || !pwd) {
      throw new Error('Enter your Peloton email/username and password.');
    }

    let tokens = null;
    let lastErr = null;

    // Strategy 1: Official Peloton Auth0 OAuth2 PKCE flow
    try {
      tokens = await this._auth0PkceLogin(username, pwd);
    } catch (err) {
      lastErr = err;
    }

    // Strategy 2: Auth0 OAuth2 Password-Realm grant fallback
    if (!tokens) {
      try {
        tokens = await this._auth0PasswordGrant(username, pwd);
      } catch (err) {
        if (!lastErr) lastErr = err;
      }
    }

    // Strategy 3: Legacy Peloton session endpoint fallback
    if (!tokens) {
      try {
        tokens = await this._legacySessionLogin(username, pwd);
      } catch (err) {
        if (!lastErr) lastErr = err;
      }
    }

    if (!tokens) {
      throw new Error(lastErr?.message || 'Peloton authentication failed. Check your email/password or use the Bearer/Refresh Token tab if your account uses Apple/Google SSO.');
    }

    return this._finalizeSessionAndVerify(tokens);
  }

  async pairWithTokens({ accessToken = '', refreshToken = '', sessionId = '' } = {}) {
    const cleanAccess = String(accessToken || '').trim().replace(/^Bearer\s+/i, '');
    const cleanRefresh = String(refreshToken || '').trim();
    const cleanSess = String(sessionId || '').trim();

    if (!cleanAccess && !cleanRefresh && !cleanSess) {
      throw new Error('Paste a valid Peloton Access Token, Refresh Token, or Session ID.');
    }

    let tokens = {
      accessToken: cleanAccess || null,
      refreshToken: cleanRefresh || null,
      sessionId: cleanSess || null,
      expiresAt: cleanAccess ? (parseJwtExpMs(cleanAccess) || (Date.now() + 36 * 3600 * 1000)) : 0
    };

    if (!tokens.accessToken && tokens.refreshToken) {
      const refreshed = await this._refreshOAuthToken(tokens.refreshToken);
      tokens = { ...tokens, ...refreshed };
    }

    return this._finalizeSessionAndVerify(tokens);
  }

  async _auth0PkceLogin(username, password) {
    const { verifier, challenge } = generatePkcePair();
    const initState = crypto.randomBytes(16).toString('base64url');
    const nonce = crypto.randomBytes(16).toString('base64url');
    const jar = new Map();

    const authUrl = new URL(`${AUTH0_DOMAIN}/authorize`);
    authUrl.searchParams.set('client_id', AUTH0_CLIENT_ID);
    authUrl.searchParams.set('audience', AUTH0_AUDIENCE);
    authUrl.searchParams.set('scope', AUTH0_SCOPE);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('response_mode', 'query');
    authUrl.searchParams.set('redirect_uri', AUTH0_REDIRECT_URI);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', initState);
    authUrl.searchParams.set('nonce', nonce);

    // Follow redirects manually to capture Auth0 cookies and login state
    let curUrl = authUrl.toString();
    let loginState = initState;
    for (let hop = 0; hop < 5; hop++) {
      const res = await this.fetchFn(curUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36',
          ...(jar.size ? { Cookie: serializeCookieJar(jar) } : {})
        },
        signal: AbortSignal.timeout(15000)
      });
      mergeSetCookies(jar, res.headers);
      const loc = res.headers.get('location');
      if (loc && res.status >= 300 && res.status < 400) {
        const resolved = new URL(loc, curUrl);
        if (resolved.searchParams.get('state')) {
          loginState = resolved.searchParams.get('state');
        }
        curUrl = resolved.toString();
        continue;
      }
      break;
    }

    const csrf = jar.get('_csrf') || '';
    const loginPayload = {
      client_id: AUTH0_CLIENT_ID,
      redirect_uri: AUTH0_REDIRECT_URI,
      tenant: 'peloton-prod',
      response_type: 'code',
      scope: AUTH0_SCOPE,
      audience: AUTH0_AUDIENCE,
      _csrf: csrf,
      state: loginState,
      _intstate: 'deprecated',
      username,
      password,
      connection: AUTH0_CONNECTION
    };

    const upRes = await this.fetchFn(`${AUTH0_DOMAIN}/usernamepassword/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Origin: AUTH0_DOMAIN,
        Referer: curUrl,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36',
        ...(jar.size ? { Cookie: serializeCookieJar(jar) } : {})
      },
      body: JSON.stringify(loginPayload),
      signal: AbortSignal.timeout(15000)
    });
    mergeSetCookies(jar, upRes.headers);
    const upText = await upRes.text();

    if (upRes.status >= 400) {
      let msg = 'Invalid Peloton email or password.';
      try {
        const j = JSON.parse(upText);
        msg = j.description || j.error_description || j.message || msg;
      } catch {}
      throw new Error(msg);
    }

    const form = parseHiddenFormInputs(upText);
    if (!form.action || !Object.keys(form.fields).length) {
      throw new Error('Unexpected Auth0 callback response (if MFA/SSO is enabled, use the Token tab).');
    }

    const cbUrl = new URL(form.action, AUTH0_DOMAIN).toString();
    const formBody = new URLSearchParams(form.fields).toString();

    let nextLocUrl = cbUrl;
    let authCode = '';
    let method = 'POST';
    let body = formBody;

    for (let hop = 0; hop < 6; hop++) {
      const cbRes = await this.fetchFn(nextLocUrl, {
        method,
        redirect: 'manual',
        headers: {
          ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36',
          ...(jar.size ? { Cookie: serializeCookieJar(jar) } : {})
        },
        body: method === 'POST' ? body : undefined,
        signal: AbortSignal.timeout(15000)
      });
      mergeSetCookies(jar, cbRes.headers);
      const loc = cbRes.headers.get('location');
      if (!loc) break;
      const parsedLoc = new URL(loc, nextLocUrl);
      if (parsedLoc.searchParams.get('code')) {
        authCode = parsedLoc.searchParams.get('code');
        break;
      }
      if (parsedLoc.searchParams.get('error')) {
        throw new Error(parsedLoc.searchParams.get('error_description') || parsedLoc.searchParams.get('error'));
      }
      nextLocUrl = parsedLoc.toString();
      method = 'GET';
      body = undefined;
    }

    if (!authCode) {
      throw new Error('Could not obtain authorization code from Peloton Auth0.');
    }

    const tokRes = await this.fetchFn(`${AUTH0_DOMAIN}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: AUTH0_CLIENT_ID,
        code_verifier: verifier,
        code: authCode,
        redirect_uri: AUTH0_REDIRECT_URI
      }),
      signal: AbortSignal.timeout(15000)
    });
    const tokJson = await tokRes.json();
    if (!tokRes.ok || !tokJson?.access_token) {
      throw new Error(tokJson?.error_description || tokJson?.message || 'Token exchange failed.');
    }

    const expiresMs = tokJson.expires_in
      ? Date.now() + Number(tokJson.expires_in) * 1000
      : (parseJwtExpMs(tokJson.access_token) || (Date.now() + 48 * 3600 * 1000));

    return {
      accessToken: tokJson.access_token,
      refreshToken: tokJson.refresh_token || null,
      expiresAt: expiresMs
    };
  }

  async _auth0PasswordGrant(username, password) {
    const res = await this.fetchFn(`${AUTH0_DOMAIN}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'http://auth0.com/oauth/grant-type/password-realm',
        client_id: AUTH0_CLIENT_ID,
        audience: AUTH0_AUDIENCE,
        scope: AUTH0_SCOPE,
        realm: AUTH0_CONNECTION,
        username,
        password
      }),
      signal: AbortSignal.timeout(15000)
    });
    const j = await res.json();
    if (!res.ok || !j?.access_token) {
      throw new Error(j?.error_description || 'Password grant unavailable.');
    }
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token || null,
      expiresAt: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : (parseJwtExpMs(j.access_token) || (Date.now() + 48 * 3600 * 1000))
    };
  }

  async _legacySessionLogin(username, password) {
    const res = await this.fetchFn(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Peloton-Platform': 'web' },
      body: JSON.stringify({ username_or_email: username, password }),
      signal: AbortSignal.timeout(15000)
    });
    const j = await res.json();
    if (!res.ok || (!j?.session_id && !j?.user_id)) {
      throw new Error(j?.message || 'Legacy session login unavailable.');
    }
    return {
      accessToken: null,
      refreshToken: null,
      sessionId: j.session_id,
      userId: j.user_id,
      expiresAt: 0
    };
  }

  async _refreshOAuthToken(refreshToken) {
    const res = await this.fetchFn(`${AUTH0_DOMAIN}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: AUTH0_CLIENT_ID,
        refresh_token: refreshToken
      }),
      signal: AbortSignal.timeout(15000)
    });
    const j = await res.json();
    if (!res.ok || !j?.access_token) {
      throw new Error(j?.error_description || 'Refresh token expired or revoked.');
    }
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token || refreshToken,
      expiresAt: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : (parseJwtExpMs(j.access_token) || (Date.now() + 48 * 3600 * 1000))
    };
  }

  async _apiGet(urlPath, creds) {
    const headers = {
      Accept: 'application/json',
      'Peloton-Platform': 'web',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36'
    };
    if (creds.accessToken) {
      headers.Authorization = `Bearer ${creds.accessToken}`;
    } else if (creds.sessionId) {
      headers.Cookie = `peloton_session_id=${creds.sessionId}`;
    }
    return this.fetchFn(`${API_BASE}${urlPath}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000)
    });
  }

  async _ensureFreshCredentials() {
    let creds = this.vault.load();
    if (!creds) throw new Error('Peloton is not paired yet.');
    if (creds.refreshToken && creds.expiresAt && Date.now() >= (Number(creds.expiresAt) - 10 * 60 * 1000)) {
      const next = await this._refreshOAuthToken(creds.refreshToken);
      creds = { ...creds, ...next };
      this.vault.save(creds);
    }
    return creds;
  }

  async _finalizeSessionAndVerify(partialTokens) {
    const meRes = await this._apiGet('/api/me', partialTokens);
    if (!meRes.ok) {
      throw new Error(`Peloton profile check failed (HTTP ${meRes.status}).`);
    }
    const me = await meRes.json();
    if (!me?.id) {
      throw new Error('Peloton profile response did not include a user ID.');
    }

    const stored = {
      ...partialTokens,
      userId: String(me.id),
      username: String(me.username || me.name || 'Peloton Rider')
    };
    this.vault.save(stored);
    this.profile = {
      userId: stored.userId,
      username: stored.username,
      totalWorkouts: Number(me.total_workouts || 0)
    };
    await this.refreshWorkoutState();
    return { profile: this.profile, state: this.latestState };
  }

  async refreshWorkoutState() {
    let creds = await this._ensureFreshCredentials();
    if (!creds.userId) {
      const meRes = await this._apiGet('/api/me', creds);
      if (meRes.status === 401 && creds.refreshToken) {
        const refreshed = await this._refreshOAuthToken(creds.refreshToken);
        creds = { ...creds, ...refreshed };
        this.vault.save(creds);
      }
      const meRes2 = meRes.ok ? meRes : await this._apiGet('/api/me', creds);
      if (!meRes2.ok) throw new Error(`Peloton /api/me returned HTTP ${meRes2.status}`);
      const me = await meRes2.json();
      creds.userId = String(me.id);
      creds.username = String(me.username || me.name || 'Peloton Rider');
      this.vault.save(creds);
      this.profile = { userId: creds.userId, username: creds.username, totalWorkouts: Number(me.total_workouts || 0) };
    } else if (!this.profile) {
      this.profile = { userId: creds.userId, username: creds.username || 'Peloton Rider', totalWorkouts: 0 };
    }

    let wRes = await this._apiGet(`/api/user/${encodeURIComponent(creds.userId)}/workouts?joins=ride,ride.instructor&limit=5&page=0`, creds);
    if (wRes.status === 401 && creds.refreshToken) {
      const refreshed = await this._refreshOAuthToken(creds.refreshToken);
      creds = { ...creds, ...refreshed };
      this.vault.save(creds);
      wRes = await this._apiGet(`/api/user/${encodeURIComponent(creds.userId)}/workouts?joins=ride,ride.instructor&limit=5&page=0`, creds);
    }
    if (!wRes.ok) {
      throw new Error(`Peloton workouts poll returned HTTP ${wRes.status}`);
    }
    const wJson = await wRes.json();
    this.latestState = parsePelotonWorkouts(wJson, { cyclingOnly: this.cyclingOnly });
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(this.latestState);
    }
    return this.latestState;
  }
}

module.exports = {
  EncryptedVault,
  PelotonClient,
  generatePkcePair,
  parseHiddenFormInputs,
  parsePelotonWorkouts
};
