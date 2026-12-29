'use strict';

const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIVE_HIGHEST_URL = 'https://www.alarm.com/web/api/video/liveVideoHighestResSources/';
const LIVE_STANDARD_URL = 'https://www.alarm.com/web/api/video/liveVideoSources/';
const SNAPSHOT_TTL_MS = 12_000;
const MAX_STREAM_DURATION_MS = 5 * 60_000; // Safety cap to protect Alarm.com concurrent stream limits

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
    if (!item || typeof item !== 'object') continue;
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
  const iceServers = parseIceServersConfig(attrs.iceServers || attrs.proxyIceServers);
  const directUrl = String(attrs.proxyUrl || attrs.rtspUrl || attrs.hlsUrl || attrs.streamUrl || '').trim();
  const rawStreamId = attrs.janusStreamId ?? attrs.streamId ?? attrs.mountpointId ?? attrs.id;
  const parsedId = Number(rawStreamId);
  const streamId = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : null;
  const pin = attrs.janusPin || attrs.pin ? String(attrs.janusPin || attrs.pin) : null;

  return {
    isJanus: Boolean(janusGatewayUrl && janusGatewayUrl.startsWith('ws')),
    janusGatewayUrl,
    janusToken,
    iceServers,
    streamId,
    pin,
    directUrl
  };
}

function buildLocalRtpSdpFromOffer(offerSdp, localPort) {
  const lines = String(offerSdp || '').replace(/\r\n/g, '\n').split('\n');
  let inVideo = false;
  let chosenPt = '96';
  const rtpmapLines = [];
  const fmtpLines = [];

  for (const line of lines) {
    if (line.startsWith('m=video ')) {
      inVideo = true;
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 4) chosenPt = parts[3];
      continue;
    }
    if (line.startsWith('m=') && !line.startsWith('m=video ')) {
      inVideo = false;
      continue;
    }
    if (!inVideo) continue;
    if (/^a=rtpmap:(\d+)\s+H264\/90000/i.test(line)) {
      const m = line.match(/^a=rtpmap:(\d+)/i);
      if (m) chosenPt = m[1];
      rtpmapLines.push(line);
    } else if (line.startsWith(`a=fmtp:${chosenPt} `) || /^a=fmtp:\d+\s+.*packetization-mode/i.test(line)) {
      fmtpLines.push(line);
    }
  }

  const sdpOut = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=TELUS-HomeKit-WebRTC',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    `m=video ${localPort} RTP/AVP ${chosenPt}`,
    ...(rtpmapLines.length ? rtpmapLines : [`a=rtpmap:${chosenPt} H264/90000`]),
    ...fmtpLines
  ];
  return { payloadType: Number(chosenPt) || 96, sdpText: sdpOut.join('\r\n') + '\r\n' };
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
    this.closed = false;
  }

  _sendJanus(payload) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.ws) return reject(new Error('Janus WebSocket closed'));
      const tx = crypto.randomBytes(8).toString('hex');
      const msg = { ...payload, transaction: tx };
      if (this.cfg.janusToken) msg.token = this.cfg.janusToken;
      const timer = setTimeout(() => {
        this.pendingTx.delete(tx);
        reject(new Error(`Janus request timed out (${payload.janus})`));
      }, 10000);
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
      const openTimer = setTimeout(() => reject(new Error('Janus WebSocket connect timeout')), 10000);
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
        });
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
    });

    const jsep = watchRes?.jsep;
    if (!jsep?.sdp) {
      throw new Error('Janus watch response did not include an H.264 SDP offer');
    }

    const sdpMeta = buildLocalRtpSdpFromOffer(jsep.sdp, this.localRtpPort);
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
          outPkt.header.payloadType = sdpMeta.payloadType;
          this.udpOut.send(outPkt.serialize(), this.localRtpPort, '127.0.0.1');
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
          const res = await fetch(snapUrl, { signal: AbortSignal.timeout(9000) });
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
    this._fetchLatestSnapshotBuffer(false)
      .then(buf => callback(null, buf))
      .catch(() => callback(null, generateFallbackJpeg(this.ffmpegBin)));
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
    for (const base of [LIVE_HIGHEST_URL, LIVE_STANDARD_URL]) {
      for (const candidate of [cameraId, shortId]) {
        if (!candidate) continue;
        try {
          const body = await this.adcApi.authenticatedGet(`${base}${candidate}`, auth);
          const parsed = parseLiveVideoSourceAttributes(body);
          if (parsed.isJanus || parsed.directUrl) return parsed;
        } catch {}
      }
    }
    return null;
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

  async _startLiveSession(sessionId, pending, videoReq) {
    const camId = String(this.accessory.context.accID || '');
    const camName = String(this.accessory.context.name || 'TELUS Camera');
    const activeRecord = { janusRelay: null, ffmpeg: null, snapshotLoop: null, maxTimer: null };
    this.ongoingSessions.set(sessionId, activeRecord);

    activeRecord.maxTimer = setTimeout(() => {
      this._stopSession(sessionId);
    }, MAX_STREAM_DURATION_MS);
    if (typeof activeRecord.maxTimer.unref === 'function') activeRecord.maxTimer.unref();

    let sourceCfg = null;
    try {
      sourceCfg = await this._queryAlarmComLiveSource(camId);
    } catch {}

    // Tier 1: Live Janus WebRTC H.264 Stream (ADC-V723, ADC-V722W, and WebRTC-capable cameras)
    if (sourceCfg?.isJanus) {
      try {
        const localRtpPort = await reserveLoopbackUdpPort('udp4');
        const relay = new JanusWebRtcRelay({ sourceConfig: sourceCfg, localRtpPort, log: this.log });
        activeRecord.janusRelay = relay;
        const sdpMeta = await relay.start();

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
        ff.once('close', () => this._stopSession(sessionId));
        this.log.info?.(`[TELUS Camera] Started live Janus WebRTC stream for "${camName}".`);
        return;
      } catch (err) {
        try { activeRecord.janusRelay?.stop(); } catch {}
        activeRecord.janusRelay = null;
        this.log.warn?.(`[TELUS Camera] WebRTC handshake unavailable for "${camName}" (${err?.message || err}); falling back to live snapshot stream.`);
      }
    }

    // Tier 2: Direct Proxy Stream if provided by Alarm.com
    if (sourceCfg?.directUrl) {
      const ffArgs = [
        '-hide_banner', '-loglevel', 'error',
        ...(sourceCfg.directUrl.startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
        '-i', sourceCfg.directUrl,
        ...this._buildSrtpOutputArgs(pending, videoReq)
      ];
      const ff = spawn(this.ffmpegBin, ffArgs, { stdio: 'ignore', windowsHide: true });
      activeRecord.ffmpeg = ff;
      ff.once('close', () => this._stopSession(sessionId));
      return;
    }

    // Tier 3: Live-Refreshing Snapshot Stream Fallback (ensures SkyBell ADC-VDB105 Doorbell PiP popups always work!)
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
    ff.once('close', () => this._stopSession(sessionId));

    let latestFrame = await this._fetchLatestSnapshotBuffer(true);
    if (ff.stdin.writable && latestFrame.length > 0) {
      ff.stdin.write(latestFrame);
    }
    let tickCount = 0;
    activeRecord.snapshotLoop = setInterval(async () => {
      if (!this.ongoingSessions.has(sessionId) || !ff.stdin.writable) return;
      tickCount++;
      if (tickCount % 4 === 0) {
        try {
          const refreshed = await this._fetchLatestSnapshotBuffer(true);
          if (refreshed.length > 0) latestFrame = refreshed;
        } catch {}
      }
      try {
        if (ff.stdin.writable && latestFrame.length > 0) ff.stdin.write(latestFrame);
      } catch {}
    }, 1000);
    if (typeof activeRecord.snapshotLoop.unref === 'function') activeRecord.snapshotLoop.unref();
    this.log.info?.(`[TELUS Camera] Started live snapshot-refresh stream for "${camName}" (${this.accessory.context.model || 'Doorbell'}).`);
  }

  _stopSession(sessionId) {
    const sess = this.ongoingSessions.get(sessionId);
    if (!sess) return;
    this.ongoingSessions.delete(sessionId);
    if (sess.maxTimer) clearTimeout(sess.maxTimer);
    if (sess.snapshotLoop) clearInterval(sess.snapshotLoop);
    if (sess.janusRelay) {
      try { sess.janusRelay.stop(); } catch {}
    }
    if (sess.ffmpeg) {
      try { sess.ffmpeg.stdin?.end(); } catch {}
      try { sess.ffmpeg.kill('SIGKILL'); } catch {}
    }
    try { this.controller?.forceStopStreamingSession(sessionId); } catch {}
  }
}

module.exports = {
  AdcCameraStreamingDelegate,
  buildLocalRtpSdpFromOffer,
  parseIceServersConfig,
  parseLiveVideoSourceAttributes,
  resolveFfmpegBinary
};
