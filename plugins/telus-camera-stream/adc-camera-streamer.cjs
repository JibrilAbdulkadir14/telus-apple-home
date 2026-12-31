'use strict';

const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');

const LIVE_HIGHEST_URL = 'https://www.alarm.com/web/api/video/liveVideoHighestResSources/';
const LIVE_STANDARD_URL = 'https://www.alarm.com/web/api/video/liveVideoSources/';
const SNAPSHOT_TTL_MS = 25_000;
const SNAPSHOT_FAST_DEADLINE_MS = 2_200;
const MAX_STREAM_DURATION_MS = 5 * 60_000; // Safety cap to protect Alarm.com concurrent stream limits
const JANUS_STEP_TIMEOUT_MS = 7_500;
const WEBRTC_FIRST_RTP_TIMEOUT_MS = 5_500;
const PROXY_FIRST_DATA_TIMEOUT_MS = 4_500;

function resolveModuleCandidates(pkgName) {
  const roots = [];
  if (process.env.UIX_CUSTOM_PLUGIN_PATH) roots.push(process.env.UIX_CUSTOM_PLUGIN_PATH);
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  roots.push(
    path.resolve(__dirname, '..', '..', '..'),
    path.resolve(__dirname, '..', '..', '..', '..'),
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules'
  );
  for (const r of roots) {
    try {
      return require(path.join(r, pkgName));
    } catch {}
  }
  try {
    return require(pkgName);
  } catch {
    return null;
  }
}

function resolveWsClass() {
  const roots = [];
  if (process.env.UIX_CUSTOM_PLUGIN_PATH) roots.push(process.env.UIX_CUSTOM_PLUGIN_PATH);
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  roots.push(path.resolve(__dirname, '..', '..', '..'), '/opt/homebrew/lib/node_modules', '/usr/local/lib/node_modules');
  for (const r of roots) {
    for (const sub of ['ws', 'homebridge-config-ui-x/node_modules/ws', 'werift/node_modules/ws', 'homebridge-qolsys/node_modules/ws']) {
      try {
        const m = require(path.join(r, sub));
        return m.WebSocket || m.default || m;
      } catch {}
    }
  }
  return globalThis.WebSocket || null;
}

function resolveFfmpegBinary() {
  const mod = resolveModuleCandidates('ffmpeg-for-homebridge');
  if (typeof mod === 'string' && mod && fs.existsSync(mod)) {
    return mod;
  }
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

function parseIceServersConfig(rawIce) {
  if (!rawIce) return [{ urls: 'stun:stun.l.google.com:19302' }];
  let parsed = rawIce;
  if (typeof rawIce === 'string') {
    try {
      parsed = JSON.parse(rawIce);
    } catch {
      return [{ urls: 'stun:stun.l.google.com:19302' }];
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.iceServers) ? parsed.iceServers : [parsed]);

  const out = [];
  for (const item of list) {
    if (!item) continue;
    if (Array.isArray(item) && item.length >= 1) {
      // Support coturnAddressesTuplets [url, username, credential]
      const entry = { urls: String(item[0]) };
      if (item[1]) entry.username = String(item[1]);
      if (item[2]) entry.credential = String(item[2]);
      out.push(entry);
      continue;
    }
    if (typeof item !== 'object') continue;
    const urls = item.urls || item.url;
    if (!urls) continue;
    const entry = { urls };
    if (item.username) entry.username = String(item.username);
    if (item.credential) entry.credential = String(item.credential);
    out.push(entry);
  }
  return out.length ? out : [{ urls: 'stun:stun.l.google.com:19302' }];
}

function parseLiveVideoSourceAttributes(apiBody) {
  const attrs = apiBody?.data?.attributes || apiBody?.attributes || apiBody || {};
  const janusGatewayUrl = String(attrs.janusGatewayUrl || attrs.gatewayUrl || '').trim();
  const janusToken = String(attrs.janusToken || attrs.token || '').trim();
  const iceServers = parseIceServersConfig(
    attrs.iceServers || attrs.proxyIceServers || attrs.coturnAddressesTuplets
  );

  const rawProxyCandidate = String(
    attrs.betaPlayerProxyUrl || attrs.proxyUrl || attrs.rtspUrl || attrs.hlsUrl || attrs.streamUrl || ''
  ).trim();

  const isJanus = Boolean(janusGatewayUrl && /^wss?:\/\//i.test(janusGatewayUrl));
  const wsProxyUrl = !isJanus && /^wss?:\/\//i.test(rawProxyCandidate) ? rawProxyCandidate : '';
  const directUrl = !isJanus && /^(rtsps?|https?):\/\//i.test(rawProxyCandidate) ? rawProxyCandidate : '';

  const rawStreamId = attrs.janusStreamId ?? attrs.streamId ?? attrs.mountpointId ?? attrs.id;
  const parsedId = Number(rawStreamId);
  const streamId = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : null;
  const pin = attrs.janusPin || attrs.pin ? String(attrs.janusPin || attrs.pin) : null;

  return {
    isJanus,
    janusGatewayUrl,
    janusToken,
    iceServers,
    streamId,
    pin,
    wsProxyUrl,
    directUrl,
    isMjpeg: Boolean(attrs.isMjpeg),
    streamUsage: String(attrs.streamUsage || '')
  };
}

function buildLocalRtpSdpFromOffer(offerSdp, localPort, preferredPayloadType = null) {
  const lines = String(offerSdp || '').replace(/\r\n/g, '\n').split('\n');
  let inVideo = false;
  const videoPtsOrder = [];
  const rtpmapByPt = new Map();
  const fmtpByPt = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('m=video ')) {
      inVideo = true;
      const parts = line.split(/\s+/);
      for (let i = 3; i < parts.length; i++) {
        if (/^\d+$/.test(parts[i])) videoPtsOrder.push(parts[i]);
      }
      continue;
    }
    if (line.startsWith('m=') && !line.startsWith('m=video ')) {
      inVideo = false;
      continue;
    }
    if (!inVideo) continue;

    const rtpMatch = line.match(/^a=rtpmap:(\d+)\s+H264\/90000/i);
    if (rtpMatch) {
      rtpmapByPt.set(rtpMatch[1], line);
      continue;
    }
    const fmtpMatch = line.match(/^a=fmtp:(\d+)\s+(.+)$/i);
    if (fmtpMatch) {
      fmtpByPt.set(fmtpMatch[1], line);
    }
  }

  const h264Candidates = videoPtsOrder.filter(pt => rtpmapByPt.has(pt));
  for (const pt of rtpmapByPt.keys()) {
    if (!h264Candidates.includes(pt)) h264Candidates.push(pt);
  }

  let chosenPt = preferredPayloadType !== null && preferredPayloadType !== undefined
    ? String(preferredPayloadType)
    : null;

  if (!chosenPt || (rtpmapByPt.size > 0 && !rtpmapByPt.has(chosenPt))) {
    // Prefer packetization-mode=1 / Baseline (42e0 / 4200) when multiple H.264 PTs exist (e.g. ADC-V722W)
    const baselinePt = h264Candidates.find(pt => {
      const f = fmtpByPt.get(pt) || '';
      return /packetization-mode=1/i.test(f) && /profile-level-id=42/i.test(f);
    });
    const pktMode1Pt = h264Candidates.find(pt => /packetization-mode=1/i.test(fmtpByPt.get(pt) || ''));
    chosenPt = baselinePt || pktMode1Pt || h264Candidates[0] || videoPtsOrder[0] || '96';
  }

  const rtpmapLine = rtpmapByPt.get(chosenPt) || `a=rtpmap:${chosenPt} H264/90000`;
  const fmtpLine = fmtpByPt.get(chosenPt) || null;

  const sdpOut = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=TELUS-HomeKit-WebRTC',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    `m=video ${localPort} RTP/AVP ${chosenPt}`,
    rtpmapLine,
    ...(fmtpLine ? [fmtpLine] : [])
  ];
  return { payloadType: Number(chosenPt) || 96, sdpText: sdpOut.join('\r\n') + '\r\n' };
}

function extractNegotiatedH264Pt(sdpText) {
  if (!sdpText) return null;
  const m = String(sdpText).match(/a=rtpmap:(\d+)\s+H264\/90000/i);
  return m ? Number(m[1]) : null;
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

let cachedFallbackJpeg = null;
function generateFallbackJpeg(ffmpegBin) {
  if (cachedFallbackJpeg) return cachedFallbackJpeg;
  try {
    const buf = execFileSync(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#111827:s=1280x720:d=0.1',
      '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'
    ], { timeout: 5000, windowsHide: true });
    if (buf && buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8) {
      cachedFallbackJpeg = buf;
      return buf;
    }
  } catch {}
  return Buffer.alloc(0);
}

class JanusWebRtcRelay {
  constructor({ sourceConfig, localRtpPort, log }) {
    this.cfg = sourceConfig;
    this.localRtpPort = localRtpPort;
    this.log = log;
    this.ws = null;
    this.pc = null;
    this.udpOut = null;
    this.keepAliveTimer = null;
    this.pendingTx = new Map();
    this.sessionId = null;
    this.handleId = null;
    this.packetsReceived = 0;
    this._firstPacketWaiters = [];
    this.closed = false;
  }

  waitForFirstPacket(timeoutMs = WEBRTC_FIRST_RTP_TIMEOUT_MS) {
    if (this.packetsReceived > 0) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(this.packetsReceived > 0), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this._firstPacketWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  _sendJanus(payload, timeoutMs = JANUS_STEP_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.ws) return reject(new Error('Janus WebSocket closed'));
      const tx = crypto.randomBytes(8).toString('hex');
      const msg = { ...payload, transaction: tx };
      if (this.cfg.janusToken) msg.token = this.cfg.janusToken;
      const timer = setTimeout(() => {
        this.pendingTx.delete(tx);
        reject(new Error(`Janus request timed out (${payload.janus})`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pendingTx.set(tx, { resolve, reject, timer });
      this.ws.send(JSON.stringify(msg));
    });
  }

  async start() {
    const WsImpl = resolveWsClass();
    const werift = resolveModuleCandidates('werift');
    if (!WsImpl || !werift?.RTCPeerConnection) {
      throw new Error('werift or WebSocket module unavailable');
    }

    this.udpOut = dgram.createSocket('udp4');
    this.udpOut.on('error', () => {});

    await new Promise((resolve, reject) => {
      const ws = new WsImpl(this.cfg.janusGatewayUrl, 'janus-protocol', {
        headers: { Origin: 'https://www.alarm.com', 'User-Agent': 'Mozilla/5.0' }
      });
      this.ws = ws;
      const openTimer = setTimeout(() => reject(new Error('Janus WebSocket connect timeout')), JANUS_STEP_TIMEOUT_MS);
      if (typeof openTimer.unref === 'function') openTimer.unref();
      ws.on('open', () => { clearTimeout(openTimer); resolve(); });
      ws.on('error', err => { clearTimeout(openTimer); reject(err); });
      ws.on('message', raw => this._onJanusMessage(raw));
      ws.on('close', () => { this.closed = true; });
    });

    const createRes = await this._sendJanus({ janus: 'create' });
    this.sessionId = createRes?.data?.id;
    if (!this.sessionId) throw new Error('Janus create session returned no ID');

    this.keepAliveTimer = setInterval(() => {
      if (!this.closed && this.ws && this.sessionId) {
        try {
          this.ws.send(JSON.stringify({
            janus: 'keepalive',
            session_id: this.sessionId,
            transaction: crypto.randomBytes(6).toString('hex'),
            ...(this.cfg.janusToken ? { token: this.cfg.janusToken } : {})
          }));
        } catch {}
      }
    }, 25000);
    if (typeof this.keepAliveTimer.unref === 'function') this.keepAliveTimer.unref();

    const attachRes = await this._sendJanus({
      janus: 'attach',
      session_id: this.sessionId,
      plugin: 'janus.plugin.streaming'
    });
    this.handleId = attachRes?.data?.id;
    if (!this.handleId) throw new Error('Janus attach streaming plugin returned no handle');

    let mountpointId = this.cfg.streamId;
    if (!mountpointId) {
      try {
        const listRes = await this._sendJanus({
          janus: 'message',
          session_id: this.sessionId,
          handle_id: this.handleId,
          body: { request: 'list' }
        }, 4500);
        const list = listRes?.plugindata?.data?.list;
        if (Array.isArray(list) && list.length > 0 && list[0]?.id !== undefined) {
          mountpointId = list[0].id;
        }
      } catch {}
    }
    if (!mountpointId) mountpointId = 1;

    const watchBody = { request: 'watch', id: mountpointId, offer_audio: false, offer_video: true };
    if (this.cfg.pin) watchBody.pin = this.cfg.pin;

    const watchRes = await this._sendJanus({
      janus: 'message',
      session_id: this.sessionId,
      handle_id: this.handleId,
      body: watchBody
    }, JANUS_STEP_TIMEOUT_MS);

    const jsep = watchRes?.jsep;
    if (!jsep?.sdp) {
      throw new Error('Janus watch response did not include an H.264 SDP offer');
    }

    let targetPt = buildLocalRtpSdpFromOffer(jsep.sdp, this.localRtpPort).payloadType;
    const pc = new werift.RTCPeerConnection({
      iceServers: this.cfg.iceServers,
      bundlePolicy: 'max-bundle'
    });
    this.pc = pc;

    pc.onTrack.subscribe(track => {
      if (track.kind !== 'video') return;
      track.onReceiveRtp.subscribe(rtp => {
        if (this.closed || !this.udpOut) return;
        try {
          const outPkt = rtp.clone();
          outPkt.header.payloadType = targetPt;
          this.udpOut.send(outPkt.serialize(), this.localRtpPort, '127.0.0.1');
          this.packetsReceived++;
          if (this._firstPacketWaiters.length > 0) {
            const waiters = this._firstPacketWaiters.splice(0);
            for (const fn of waiters) fn();
          }
        } catch {}
      });
    });

    pc.onIceCandidate.subscribe(cand => {
      if (this.closed || !this.ws || !this.sessionId || !this.handleId) return;
      try {
        this.ws.send(JSON.stringify({
          janus: 'trickle',
          session_id: this.sessionId,
          handle_id: this.handleId,
          candidate: cand ? cand.toJSON() : { completed: true },
          transaction: crypto.randomBytes(6).toString('hex'),
          ...(this.cfg.janusToken ? { token: this.cfg.janusToken } : {})
        }));
      } catch {}
    });

    await pc.setRemoteDescription(jsep);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    const negotiatedPt = extractNegotiatedH264Pt(answer?.sdp);
    const sdpMeta = buildLocalRtpSdpFromOffer(jsep.sdp, this.localRtpPort, negotiatedPt);
    targetPt = sdpMeta.payloadType;

    await this._sendJanus({
      janus: 'message',
      session_id: this.sessionId,
      handle_id: this.handleId,
      body: { request: 'start' },
      jsep: { type: answer.type, sdp: answer.sdp }
    });

    return sdpMeta;
  }

  _onJanusMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    const tx = msg?.transaction;
    if (!tx || !this.pendingTx.has(tx)) return;
    // Wait past intermediate 'ack' for async plugin event containing jsep/plugindata
    if (msg.janus === 'ack') return;
    const entry = this.pendingTx.get(tx);
    this.pendingTx.delete(tx);
    clearTimeout(entry.timer);
    if (msg.janus === 'error') {
      entry.reject(new Error(msg.error?.reason || 'Janus error'));
    } else {
      entry.resolve(msg);
    }
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    for (const { reject, timer } of this.pendingTx.values()) {
      clearTimeout(timer);
      reject(new Error('Closed'));
    }
    this.pendingTx.clear();
    if (this.ws && this.sessionId) {
      try {
        this.ws.send(JSON.stringify({
          janus: 'destroy',
          session_id: this.sessionId,
          transaction: crypto.randomBytes(6).toString('hex'),
          ...(this.cfg.janusToken ? { token: this.cfg.janusToken } : {})
        }));
      } catch {}
    }
    try { this.pc?.close(); } catch {}
    try { this.ws?.close(); } catch {}
    try { this.udpOut?.close(); } catch {}
    this.pc = null;
    this.ws = null;
    this.udpOut = null;
  }
}

class WsMediaProxyRelay {
  constructor({ wsUrl, cookie, writableStdin }) {
    this.wsUrl = wsUrl;
    this.cookie = cookie;
    this.stdin = writableStdin;
    this.ws = null;
    this.bytesReceived = 0;
    this._firstChunkWaiters = [];
    this.closed = false;
  }

  waitForFirstChunk(timeoutMs = PROXY_FIRST_DATA_TIMEOUT_MS) {
    if (this.bytesReceived > 0) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(this.bytesReceived > 0), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this._firstChunkWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async start() {
    const WsImpl = resolveWsClass();
    if (!WsImpl) throw new Error('WebSocket module unavailable');
    const headers = {
      Origin: 'https://www.alarm.com',
      'User-Agent': 'Mozilla/5.0'
    };
    if (this.cookie && /\.alarm\.com(\/|:|$)/i.test(this.wsUrl)) {
      headers.Cookie = this.cookie;
    }

    await new Promise((resolve, reject) => {
      const ws = new WsImpl(this.wsUrl, { headers });
      this.ws = ws;
      const openTimer = setTimeout(() => reject(new Error('Proxy WebSocket connect timeout')), 5000);
      if (typeof openTimer.unref === 'function') openTimer.unref();
      ws.on('open', () => { clearTimeout(openTimer); resolve(); });
      ws.on('error', err => { clearTimeout(openTimer); reject(err); });
      ws.on('message', (data, isBinary) => {
        if (this.closed || !this.stdin || !this.stdin.writable) return;
        const buf = Buffer.isBuffer(data)
          ? data
          : (data instanceof ArrayBuffer ? Buffer.from(data) : (isBinary ? Buffer.from(data) : null));
        if (!buf || buf.length === 0) return;
        this.bytesReceived += buf.length;
        try { this.stdin.write(buf); } catch {}
        if (this._firstChunkWaiters.length > 0) {
          const waiters = this._firstChunkWaiters.splice(0);
          for (const fn of waiters) fn();
        }
      });
      ws.on('close', () => { this.closed = true; });
    });
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}

class AdcCameraStreamingDelegate {
  constructor({ accessory, ctx, adcApi }) {
    this.accessory = accessory;
    this.ctx = ctx;
    this.adcApi = adcApi;
    this.hap = ctx.api.hap;
    this.log = ctx.log;
    this.ffmpegBin = resolveFfmpegBinary();
    this.controller = null;

    this.snapshotCache = { buf: null, fetchedAt: 0, inflight: null };
    this.pendingSessions = new Map();
    this.ongoingSessions = new Map();
  }

  createController() {
    const { CameraController, SRTPCryptoSuites, H264Profile, H264Level } = this.hap;
    const options = {
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1920, 1080, 30],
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
    };
    this.controller = new CameraController(options);
    const warmTimer = setTimeout(() => {
      try { generateFallbackJpeg(this.ffmpegBin); } catch {}
      this._fetchLatestSnapshotBuffer(false).catch(() => {});
    }, 1500);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();
    return this.controller;
  }

  async _fetchLatestSnapshotBuffer(forceFresh = false) {
    const now = Date.now();
    if (!forceFresh && this.snapshotCache.buf && (now - this.snapshotCache.fetchedAt) < SNAPSHOT_TTL_MS) {
      return this.snapshotCache.buf;
    }
    if (this.snapshotCache.inflight) {
      return this.snapshotCache.inflight;
    }

    const job = (async () => {
      try {
        const auth = await this.ctx.loginSession();
        const camId = String(this.accessory.context.accID || '');
        const snapUrl = await this.adcApi.getCameraSnapshotUrl(camId, auth);
        if (snapUrl) {
          const res = await fetch(snapUrl, { signal: AbortSignal.timeout(8500) });
          if (res.ok) {
            const arr = await res.arrayBuffer();
            const buf = Buffer.from(arr);
            if (buf.length > 200) {
              this.snapshotCache.buf = buf;
              this.snapshotCache.fetchedAt = Date.now();
              return buf;
            }
          }
        }
      } catch {}
      if (this.snapshotCache.buf) return this.snapshotCache.buf;
      return generateFallbackJpeg(this.ffmpegBin);
    })();

    this.snapshotCache.inflight = job;
    try {
      return await job;
    } finally {
      this.snapshotCache.inflight = null;
    }
  }

  handleSnapshotRequest(_request, callback) {
    const now = Date.now();
    if (this.snapshotCache.buf && (now - this.snapshotCache.fetchedAt) < SNAPSHOT_TTL_MS) {
      callback(null, this.snapshotCache.buf);
      return;
    }

    let settled = false;
    const finish = (buf) => {
      if (settled) return;
      settled = true;
      const out = (buf && buf.length > 0)
        ? buf
        : (this.snapshotCache.buf || generateFallbackJpeg(this.ffmpegBin));
      callback(null, out);
    };

    const timer = setTimeout(() => {
      finish(this.snapshotCache.buf);
    }, SNAPSHOT_FAST_DEADLINE_MS);
    if (typeof timer.unref === 'function') timer.unref();

    this._fetchLatestSnapshotBuffer(false)
      .then(buf => {
        clearTimeout(timer);
        finish(buf);
      })
      .catch(() => {
        clearTimeout(timer);
        finish(this.snapshotCache.buf);
      });
  }

  async prepareStream(request, callback) {
    try {
      const ipv6 = request.addressVersion === 'ipv6';
      const videoReturnPort = await reserveLoopbackUdpPort(ipv6 ? 'udp6' : 'udp4');
      const videoSsrc = this.hap.CameraController.generateSynchronisationSource();
      const sessionInfo = {
        address: request.targetAddress,
        addressVersion: request.addressVersion,
        videoPort: request.video.port,
        videoReturnPort,
        videoCryptoSuite: request.video.srtpCryptoSuite,
        videoSRTP: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
        videoSSRC: videoSsrc
      };
      this.pendingSessions.set(request.sessionID, sessionInfo);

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
    const type = request.type;

    if (type === this.hap.StreamRequestTypes.STOP) {
      this._stopSession(sessionId);
      callback();
      return;
    }

    if (type === this.hap.StreamRequestTypes.RECONFIGURE) {
      callback();
      return;
    }

    if (type === this.hap.StreamRequestTypes.START) {
      const pending = this.pendingSessions.get(sessionId);
      this.pendingSessions.delete(sessionId);
      if (!pending) {
        callback(new Error('Unknown camera stream session'));
        return;
      }
      callback();
      this._startLiveSession(sessionId, pending, request.video).catch(err => {
        this.log.warn?.(`[TELUS Camera] Stream start warning for "${this.accessory.context.name}": ${err?.message || err}`);
        this._stopSession(sessionId);
      });
    }
  }

  async _queryAlarmComLiveSource(cameraId) {
    const auth = await this.ctx.loginSession();
    const shortId = String(cameraId).split('/').pop();
    const idCandidates = Array.from(new Set([cameraId, shortId].filter(Boolean)));
    const urlCandidates = [];
    for (const cid of idCandidates) {
      urlCandidates.push(`${LIVE_HIGHEST_URL}${cid}`);
      urlCandidates.push(`${LIVE_HIGHEST_URL}${cid}?isJanus=true`);
      urlCandidates.push(`${LIVE_STANDARD_URL}${cid}`);
      urlCandidates.push(`${LIVE_STANDARD_URL}${cid}?isJanus=true`);
    }

    let bestFallback = null;
    for (const url of urlCandidates) {
      try {
        const body = await this.adcApi.authenticatedGet(url, auth);
        const parsed = parseLiveVideoSourceAttributes(body);
        parsed.cookie = auth?.cookie || '';
        if (parsed.isJanus) {
          return parsed; // Always prefer Janus WebRTC when available
        }
        if (!bestFallback && (parsed.wsProxyUrl || parsed.directUrl)) {
          bestFallback = parsed;
        }
      } catch {}
    }
    return bestFallback;
  }

  _buildSrtpOutputArgs(pending, videoReq) {
    const width = Math.min(1920, Number(videoReq?.width) || 1280);
    const height = Math.min(1080, Number(videoReq?.height) || 720);
    const fps = Math.min(30, Math.max(10, Number(videoReq?.fps) || 24));
    const maxBitrate = Math.max(299, Number(videoReq?.max_bit_rate) || 1200);
    const pt = Number(videoReq?.pt) || 99;
    const mtu = Number(videoReq?.mtu) || 1316;
    const srtpSuite = 'AES_CM_128_HMAC_SHA1_80';
    const srtpParams = pending.videoSRTP.toString('base64');
    const targetUrl = `srtp://${pending.address}:${pending.videoPort}?rtcpport=${pending.videoPort}&pkt_size=${mtu}`;

    return [
      '-an', '-sn', '-dn',
      '-codec:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-color_range', 'mpeg',
      '-profile:v', 'baseline',
      '-level:v', '3.1',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-bf', '0',
      '-vf', `scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
      '-r', String(fps),
      '-b:v', `${maxBitrate}k`,
      '-maxrate', `${maxBitrate}k`,
      '-bufsize', `${maxBitrate * 2}k`,
      '-g', String(fps * 2),
      '-payload_type', String(pt),
      '-ssrc', String(pending.videoSSRC),
      '-f', 'rtp',
      '-srtp_out_suite', srtpSuite,
      '-srtp_out_params', srtpParams,
      targetUrl
    ];
  }

  _cleanupTierProcess(activeRecord) {
    if (activeRecord.janusRelay) {
      try { activeRecord.janusRelay.stop(); } catch {}
      activeRecord.janusRelay = null;
    }
    if (activeRecord.wsProxyRelay) {
      try { activeRecord.wsProxyRelay.stop(); } catch {}
      activeRecord.wsProxyRelay = null;
    }
    if (activeRecord.ffmpeg) {
      const oldFf = activeRecord.ffmpeg;
      activeRecord.ffmpeg = null;
      oldFf.removeAllListeners('close');
      try { oldFf.stdin?.end(); } catch {}
      try { oldFf.kill('SIGKILL'); } catch {}
    }
  }

  async _startLiveSession(sessionId, pending, videoReq) {
    const camId = String(this.accessory.context.accID || '');
    const camName = String(this.accessory.context.name || 'TELUS Camera');
    const camModel = String(this.accessory.context.model || 'Camera');
    const activeRecord = {
      janusRelay: null,
      wsProxyRelay: null,
      ffmpeg: null,
      snapshotLoop: null,
      maxTimer: null
    };
    this.ongoingSessions.set(sessionId, activeRecord);

    activeRecord.maxTimer = setTimeout(() => {
      this._stopSession(sessionId);
    }, MAX_STREAM_DURATION_MS);
    if (typeof activeRecord.maxTimer.unref === 'function') activeRecord.maxTimer.unref();

    if (this.accessory.context.isNotCommunicating) {
      this.log.warn?.(`[TELUS Camera] "${camName}" (${camModel}) is reported offline by TELUS/Alarm.com; serving live snapshot fallback.`);
    }

    let sourceCfg = null;
    const isSkybellLocked = /VDB105|SKYBELL/i.test(camModel);
    if (!isSkybellLocked && !this.accessory.context.isNotCommunicating) {
      try {
        sourceCfg = await this._queryAlarmComLiveSource(camId);
      } catch {}
    }

    if (!this.ongoingSessions.has(sessionId)) return;

    // Tier 1: Live Janus WebRTC H.264 Stream (ADC-V723, ADC-V722W, and WebRTC-capable cameras)
    if (sourceCfg?.isJanus) {
      try {
        const localRtpPort = await reserveLoopbackUdpPort('udp4');
        const relay = new JanusWebRtcRelay({ sourceConfig: sourceCfg, localRtpPort, log: this.log });
        activeRecord.janusRelay = relay;
        const sdpMeta = await relay.start();

        if (!this.ongoingSessions.has(sessionId)) {
          relay.stop();
          return;
        }

        const ffArgs = [
          '-hide_banner', '-loglevel', 'error',
          '-protocol_whitelist', 'pipe,udp,rtp,crypto,data',
          '-fflags', '+nobuffer+genpts+discardcorrupt',
          '-flags', 'low_delay',
          '-f', 'sdp',
          '-i', 'pipe:0',
          ...this._buildSrtpOutputArgs(pending, videoReq)
        ];
        const ff = spawn(this.ffmpegBin, ffArgs, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
        activeRecord.ffmpeg = ff;
        ff.stdin.on('error', () => {});
        ff.stdin.end(sdpMeta.sdpText);

        const gotRtp = await relay.waitForFirstPacket(WEBRTC_FIRST_RTP_TIMEOUT_MS);
        if (!this.ongoingSessions.has(sessionId)) return;

        if (gotRtp && ff.exitCode === null) {
          ff.once('close', () => {
            if (activeRecord.ffmpeg === ff) this._stopSession(sessionId);
          });
          this.log.info?.(`[TELUS Camera] Started live Janus WebRTC stream for "${camName}" (${camModel}).`);
          return;
        }
        throw new Error('No WebRTC RTP video packets arrived before timeout');
      } catch (err) {
        this._cleanupTierProcess(activeRecord);
        this.log.warn?.(`[TELUS Camera] WebRTC stream unavailable for "${camName}" (${camModel}: ${err?.message || err}); trying proxy/snapshot fallback.`);
      }
    }

    if (!this.ongoingSessions.has(sessionId)) return;

    // Tier 2A: Alarm.com WebSocket Media Proxy (`betaPlayerProxyUrl` / `proxyUrl` on older ADC-V722W cameras)
    if (sourceCfg?.wsProxyUrl) {
      try {
        const ffArgs = [
          '-hide_banner', '-loglevel', 'error',
          '-fflags', '+nobuffer+genpts+discardcorrupt',
          '-flags', 'low_delay',
          '-i', 'pipe:0',
          ...this._buildSrtpOutputArgs(pending, videoReq)
        ];
        const ff = spawn(this.ffmpegBin, ffArgs, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
        activeRecord.ffmpeg = ff;
        ff.stdin.on('error', () => {});

        const wsRelay = new WsMediaProxyRelay({
          wsUrl: sourceCfg.wsProxyUrl,
          cookie: sourceCfg.cookie,
          writableStdin: ff.stdin
        });
        activeRecord.wsProxyRelay = wsRelay;
        await wsRelay.start();

        const gotMedia = await wsRelay.waitForFirstChunk(PROXY_FIRST_DATA_TIMEOUT_MS);
        if (!this.ongoingSessions.has(sessionId)) return;

        if (gotMedia && ff.exitCode === null) {
          ff.once('close', () => {
            if (activeRecord.ffmpeg === ff) this._stopSession(sessionId);
          });
          this.log.info?.(`[TELUS Camera] Started live WebSocket proxy stream for "${camName}" (${camModel}).`);
          return;
        }
        throw new Error('WebSocket proxy delivered no media bytes');
      } catch (err) {
        this._cleanupTierProcess(activeRecord);
        this.log.warn?.(`[TELUS Camera] WebSocket proxy fallback for "${camName}" (${camModel}: ${err?.message || err}); switching to live snapshot stream.`);
      }
    }

    if (!this.ongoingSessions.has(sessionId)) return;

    // Tier 2B: Direct RTSP/HTTPS Stream if provided by Alarm.com (with early-exit fallback guard)
    if (sourceCfg?.directUrl) {
      try {
        const isHttp = /^https?:\/\//i.test(sourceCfg.directUrl);
        const ffArgs = [
          '-hide_banner', '-loglevel', 'error',
          ...(sourceCfg.directUrl.startsWith('rtsp://') || sourceCfg.directUrl.startsWith('rtsps://')
            ? ['-rtsp_transport', 'tcp']
            : []),
          ...(isHttp && sourceCfg.cookie && /\.alarm\.com(\/|:|$)/i.test(sourceCfg.directUrl)
            ? ['-headers', `Cookie: ${sourceCfg.cookie}\r\nOrigin: https://www.alarm.com\r\n`]
            : []),
          '-i', sourceCfg.directUrl,
          ...this._buildSrtpOutputArgs(pending, videoReq)
        ];
        const ff = spawn(this.ffmpegBin, ffArgs, { stdio: 'ignore', windowsHide: true });
        activeRecord.ffmpeg = ff;

        const survived = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(true), 2500);
          if (typeof timer.unref === 'function') timer.unref();
          ff.once('close', () => {
            clearTimeout(timer);
            resolve(false);
          });
        });

        if (!this.ongoingSessions.has(sessionId)) return;
        if (survived && ff.exitCode === null) {
          ff.once('close', () => {
            if (activeRecord.ffmpeg === ff) this._stopSession(sessionId);
          });
          this.log.info?.(`[TELUS Camera] Started direct proxy stream for "${camName}" (${camModel}).`);
          return;
        }
        throw new Error('Direct stream exited early');
      } catch (err) {
        this._cleanupTierProcess(activeRecord);
        this.log.warn?.(`[TELUS Camera] Direct stream fallback for "${camName}" (${camModel}: ${err?.message || err}); switching to live snapshot stream.`);
      }
    }

    if (!this.ongoingSessions.has(sessionId)) return;

    // Tier 3: Live-Refreshing Snapshot Stream Fallback (guarantees ADC-V722W & SkyBell ADC-VDB105 never show "No Response")
    await this._startSnapshotStreamFallback(sessionId, activeRecord, pending, videoReq, camName, camModel);
  }

  async _startSnapshotStreamFallback(sessionId, activeRecord, pending, videoReq, camName, camModel) {
    const ffArgs = [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe',
      '-framerate', '1',
      '-i', 'pipe:0',
      ...this._buildSrtpOutputArgs(pending, { ...videoReq, fps: 12 })
    ];
    const ff = spawn(this.ffmpegBin, ffArgs, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    activeRecord.ffmpeg = ff;
    ff.stdin.on('error', () => {});
    ff.once('close', () => {
      if (activeRecord.ffmpeg === ff) this._stopSession(sessionId);
    });

    // Race fresh snapshot against a 1.2s fast-start guard so Apple Home immediately receives H.264 SRTP frames
    let latestFrame = this.snapshotCache.buf || null;
    const freshPromise = this._fetchLatestSnapshotBuffer(true).catch(() => null);
    const fastResult = await Promise.race([
      freshPromise,
      new Promise(resolve => {
        const t = setTimeout(() => resolve(null), 1200);
        if (typeof t.unref === 'function') t.unref();
      })
    ]);

    if (fastResult && fastResult.length > 0) {
      latestFrame = fastResult;
    } else if (!latestFrame || latestFrame.length === 0) {
      latestFrame = generateFallbackJpeg(this.ffmpegBin);
    }

    if (!this.ongoingSessions.has(sessionId)) return;
    if (ff.stdin.writable && latestFrame.length > 0) {
      try { ff.stdin.write(latestFrame); } catch {}
    }

    // Update latestFrame as soon as the background fresh snapshot finishes
    freshPromise.then(buf => {
      if (buf && buf.length > 0) {
        latestFrame = buf;
        if (this.ongoingSessions.has(sessionId) && ff.stdin.writable) {
          try { ff.stdin.write(latestFrame); } catch {}
        }
      }
    });

    let tickCount = 0;
    activeRecord.snapshotLoop = setInterval(async () => {
      if (!this.ongoingSessions.has(sessionId) || !ff.stdin.writable) return;
      tickCount++;
      if (tickCount % 3 === 0) {
        try {
          const refreshed = await this._fetchLatestSnapshotBuffer(true);
          if (refreshed && refreshed.length > 0) latestFrame = refreshed;
        } catch {}
      }
      try {
        if (ff.stdin.writable && latestFrame && latestFrame.length > 0) {
          ff.stdin.write(latestFrame);
        }
      } catch {}
    }, 1000);
    if (typeof activeRecord.snapshotLoop.unref === 'function') activeRecord.snapshotLoop.unref();
    this.log.info?.(`[TELUS Camera] Started live snapshot-refresh stream for "${camName}" (${camModel}).`);
  }

  _stopSession(sessionId) {
    const sess = this.ongoingSessions.get(sessionId);
    if (!sess) return;
    this.ongoingSessions.delete(sessionId);
    if (sess.maxTimer) clearTimeout(sess.maxTimer);
    if (sess.snapshotLoop) clearInterval(sess.snapshotLoop);
    this._cleanupTierProcess(sess);
    try { this.controller?.forceStopStreamingSession(sessionId); } catch {}
  }
}

module.exports = {
  AdcCameraStreamingDelegate,
  buildLocalRtpSdpFromOffer,
  extractNegotiatedH264Pt,
  parseIceServersConfig,
  parseLiveVideoSourceAttributes,
  resolveFfmpegBinary
};
