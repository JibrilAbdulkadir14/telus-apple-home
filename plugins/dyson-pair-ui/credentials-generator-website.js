// TELUS-DYSON-PAIR-UI-PATCH-V1
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

function loadDysonDeviceClass() {
  try {
    return require('./dyson-pure-cool-device');
  } catch {
    return null;
  }
}

function loadHttpsRequest() {
  try {
    return require('./https-request');
  } catch {
    return null;
  }
}

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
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

function isPrivateIpv4(ip) {
  return net.isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

function getLocalLanPrefixes() {
  const skip = /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
  const skipSub = /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;
  const prefixes = [];
  for (const [raw, addrs] of Object.entries(os.networkInterfaces() || {})) {
    const name = raw.trim();
    if (!name || skip.test(name) || skipSub.test(name)) continue;
    for (const a of addrs || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && isPrivateIpv4(a.address) && a.address !== '192.168.56.1') {
        const pref = a.address.split('.').slice(0, 3).join('.');
        if (!prefixes.includes(pref)) prefixes.push({ prefix: pref, selfIp: a.address });
      }
    }
  }
  return prefixes;
}

function encodeMqttUtf8(str) {
  const b = Buffer.from(String(str), 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

function buildMqttConnectPacket(clientId, username, password) {
  const varHeader = Buffer.from([
    0x00, 0x06, 0x4d, 0x51, 0x49, 0x73, 0x64, 0x70, // "MQIsdp"
    0x03, // Protocol v3.1
    0xc2, // Username + Password + CleanSession
    0x00, 0x0a // Keepalive 10s
  ]);
  const payload = Buffer.concat([
    encodeMqttUtf8(clientId),
    encodeMqttUtf8(username),
    encodeMqttUtf8(password)
  ]);
  let remLen = varHeader.length + payload.length;
  const lenBytes = [];
  do {
    let digit = remLen % 128;
    remLen = Math.floor(remLen / 128);
    if (remLen > 0) digit |= 0x80;
    lenBytes.push(digit);
  } while (remLen > 0);
  return Buffer.concat([Buffer.from([0x10, ...lenBytes]), varHeader, payload]);
}

function probeDysonMqttDevice(ip, serialNumber, mqttPassword, timeoutMs = 650) {
  return new Promise(resolve => {
    let settled = false;
    const sock = new net.Socket();
    const done = ok => {
      if (!settled) {
        settled = true;
        try { sock.destroy(); } catch {}
        resolve(ok);
      }
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.on('error', () => done(false));
    sock.connect(1883, ip, () => {
      try {
        const pkt = buildMqttConnectPacket(`hb_${crypto.randomBytes(3).toString('hex')}`, serialNumber, mqttPassword);
        sock.write(pkt);
      } catch {
        done(false);
      }
    });
    sock.on('data', buf => {
      // MQTT CONNACK: 0x20, remaining length >= 2, byte[3] === 0x00 (Connection Accepted)
      if (buf && buf.length >= 4 && buf[0] === 0x20 && buf[3] === 0x00) {
        try { sock.end(Buffer.from([0xe0, 0x00])); } catch {}
        done(true);
      } else {
        done(false);
      }
    });
  });
}

async function discoverDysonIpsOnLan(devicesWithPasswords) {
  const foundBySerial = new Map();
  if (!devicesWithPasswords.length) return foundBySerial;

  const nets = getLocalLanPrefixes();
  if (!nets.length) return foundBySerial;

  // Step 1: fast TCP 1883 sweep across local /24
  const open1883 = [];
  for (const { prefix, selfIp } of nets) {
    const ips = [];
    for (let i = 2; i <= 254; i++) {
      const ip = `${prefix}.${i}`;
      if (ip !== selfIp) ips.push(ip);
    }
    for (let i = 0; i < ips.length; i += 48) {
      const batch = ips.slice(i, i + 48);
      const hits = await Promise.all(batch.map(ip => new Promise(r => {
        const s = new net.Socket();
        let d = false;
        const fin = ok => { if (!d) { d = true; s.destroy(); r(ok ? ip : null); } };
        s.setTimeout(380, () => fin(false));
        s.on('connect', () => fin(true));
        s.on('error', () => fin(false));
        s.connect(1883, ip);
      })));
      for (const h of hits) {
        if (h && !open1883.includes(h)) open1883.push(h);
      }
    }
  }

  // Step 2: match each open MQTT broker against each Dyson's unique serial + password
  for (const dev of devicesWithPasswords) {
    for (const ip of open1883) {
      if (await probeDysonMqttDevice(ip, dev.serialNumber, dev.mqttPassword, 900)) {
        foundBySerial.set(dev.serialNumber, ip);
        break;
      }
    }
  }
  return foundBySerial;
}

function decryptDysonDeviceManifest(manifestList) {
  const results = [];
  if (!Array.isArray(manifestList)) return results;
  for (const item of manifestList) {
    const brokerCreds = item?.connectedConfiguration?.mqtt?.localBrokerCredentials;
    if (!brokerCreds || !item?.serialNumber) continue;
    const clone = JSON.parse(JSON.stringify(item));
    const key = Uint8Array.from(Array(32), (_, idx) => idx + 1);
    const iv = new Uint8Array(16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const decryptedStr = decipher.update(brokerCreds, 'base64', 'utf8') + decipher.final('utf8');
    const decryptedJson = JSON.parse(decryptedStr);
    const mqttPassword = decryptedJson.apPasswordHash;
    clone.connectedConfiguration.mqtt.password = mqttPassword;

    results.push({
      serialNumber: clone.serialNumber,
      name: clone.name || clone.Name || 'Dyson Smart Purifier',
      productType: clone.productType || clone.connectedConfiguration?.mqtt?.mqttRootTopicLevel || 'Dyson',
      version: clone.version || clone.connectedConfiguration?.firmware?.version || '',
      mqttPassword,
      credentials: Buffer.from(JSON.stringify(clone), 'utf8').toString('base64')
    });
  }
  return results;
}

function dysonApiCall(httpsReq, options) {
  if (httpsReq) {
    return new Promise((resolve, reject) => {
      httpsReq(options, (err, response, body) => {
        if (err) return reject(err);
        let parsed = body;
        if (typeof parsed === 'string') {
          try { parsed = JSON.parse(parsed); } catch {}
        }
        resolve({ statusCode: response?.statusCode || 0, body: parsed });
      });
    });
  }
  return fetch(options.uri, {
    method: options.method || 'GET',
    headers: {
      ...(options.headers || {}),
      ...(options.json && typeof options.json === 'object' ? { 'Content-Type': 'application/json' } : {})
    },
    body: options.json && typeof options.json === 'object' ? JSON.stringify(options.json) : undefined,
    signal: AbortSignal.timeout(20_000)
  }).then(async r => {
    const text = await r.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch {}
    return { statusCode: r.status, body: parsed };
  });
}

const UI_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Pairing &amp; device · Dyson Smart Home</title>
  <style>
    :root{
      --bg:#eef1f7;--card:#fff;--ink:#141a2b;--mute:#5b6478;--line:#e3e7ef;--soft:#f6f8fc;
      --good:#12a150;--warn:#e58a00;--bad:#d92d20;--info:#5b6b85;
      --acc:#4f46e5;--acc2:#06b6d4;--accs:rgba(79,70,229,.10);
      --shadow:0 1px 2px rgba(16,24,40,.05),0 8px 24px -12px rgba(16,24,40,.18);
      --r:20px;
    }
    @media (prefers-color-scheme:dark){:root{
      --bg:#0b1020;--card:#141b2e;--ink:#e9edf6;--mute:#9aa4ba;--line:#26304a;--soft:#1a2238;
      --accs:rgba(99,102,241,.18);--shadow:0 1px 2px rgba(0,0,0,.3),0 10px 30px -14px rgba(0,0,0,.6);
    }}
    *{box-sizing:border-box}
    body{margin:0;font:15px/1.55 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink);min-height:100vh}
    .hidden{display:none!important}
    .ic{width:20px;height:20px;flex:none;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
    code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}
    code{background:var(--soft);border:1px solid var(--line);padding:1px 6px;border-radius:6px}
    .hero{position:relative;overflow:hidden;color:#fff;padding:26px 20px 30px;
      background:radial-gradient(900px 380px at 88% -30%,rgba(6,182,212,.55) 0,transparent 60%),
                 radial-gradient(700px 300px at 10% 130%,rgba(124,58,237,.45) 0,transparent 60%),
                 linear-gradient(135deg,#070b1f 0%,#15123f 48%,#1e3a8a 100%)}
    .hero .in{max-width:1180px;margin:0 auto;position:relative;z-index:1}
    .brand{display:flex;align-items:center;gap:12px;margin-bottom:18px}
    .brand .logo{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;background:linear-gradient(135deg,var(--acc),var(--acc2));box-shadow:0 6px 20px -6px rgba(6,182,212,.7)}
    .brand b{font-size:15px;letter-spacing:.02em}.brand small{display:block;font-size:12px;opacity:.72}
    .hero h1{margin:0;font-size:clamp(24px,3.6vw,34px);letter-spacing:-.02em}
    .hero .sub{opacity:.82;margin-top:6px;font-size:14.5px;max-width:660px}
    .chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
    .chip{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;padding:6px 11px;border-radius:99px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.18)}
    .chip .dot{width:8px;height:8px;border-radius:50%;background:#94a3b8}
    .chip.on .dot{background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.3)}
    .chip.bad .dot{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.3)}
    nav.tabs{position:sticky;top:0;z-index:30;background:var(--card);border-bottom:1px solid var(--line)}
    nav.tabs .in{max-width:1180px;margin:0 auto;display:flex;gap:4px;padding:8px 16px}
    nav.tabs a{display:inline-flex;align-items:center;gap:8px;text-decoration:none;color:var(--mute);font-size:14px;font-weight:650;padding:8px 14px;border-radius:99px}
    nav.tabs a.active{background:var(--accs);color:var(--acc)}
    @media (prefers-color-scheme:dark){nav.tabs a.active{color:#a5b4fc}}
    main{max-width:1180px;margin:0 auto;padding:4px 16px 80px}
    .panel{background:var(--card);border-radius:var(--r);padding:22px;margin:18px 0;box-shadow:var(--shadow);border:1px solid var(--line)}
    .ph{display:flex;gap:14px;align-items:flex-start;margin-bottom:16px}
    .ph .si{width:42px;height:42px;border-radius:12px;display:grid;place-items:center;background:linear-gradient(135deg,var(--acc),var(--acc2));color:#fff;flex:none}
    .ph h2{margin:0;font-size:19px}.ph p{margin:3px 0 0;color:var(--mute);font-size:14px}
    .ph .grow{flex:1}
    .steps{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:14px}
    @media (max-width:720px){.steps{grid-template-columns:1fr}}
    .step{display:flex;gap:12px;align-items:flex-start;padding:14px;border-radius:16px;background:var(--soft);border:1px solid var(--line)}
    .step .n{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;font-weight:800;font-size:14px;flex:none;background:var(--card);border:2px solid var(--line);color:var(--mute)}
    .step.act{border-color:rgba(79,70,229,.45);background:var(--accs)}.step.act .n{background:var(--acc);border-color:var(--acc);color:#fff}
    .step.done .n{background:var(--good);border-color:var(--good);color:#fff}
    .step b{display:block;font-size:14px}.step span{font-size:13px;color:var(--mute)}
    .form-grid{display:grid;grid-template-columns:180px 1fr;gap:12px;max-width:640px;margin:16px auto 0}
    @media (max-width:600px){.form-grid{grid-template-columns:1fr}}
    .inp,select.inp{appearance:none;width:100%;background:var(--card);border:1px solid var(--line);color:var(--ink);border-radius:12px;padding:11px 13px;font:15px inherit;outline:none}
    .inp:focus{border-color:var(--acc);box-shadow:0 0 0 4px var(--accs)}
    label.lb{display:block;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--mute);margin-bottom:6px}
    .otp{display:flex;gap:10px;justify-content:center;margin:16px 0 12px}
    .otp input{width:52px;height:62px;text-align:center;font:800 26px ui-monospace,Menlo,monospace;border-radius:14px;border:2px solid var(--line);background:var(--card);color:var(--ink);outline:none}
    .otp input:focus{border-color:var(--acc);box-shadow:0 0 0 4px var(--accs)}
    .btn{text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:9px 14px;border-radius:12px;cursor:pointer;font:600 14px/1.2 inherit}
    .btn:disabled{opacity:.5;cursor:not-allowed}
    .btn-primary{background:linear-gradient(135deg,var(--acc),#6366f1);border-color:transparent;color:#fff}
    .btn-good{background:linear-gradient(135deg,#0f9f4f,#22c55e);border-color:transparent;color:#fff}
    .btn-danger{color:var(--bad);border-color:rgba(217,45,32,.35);background:rgba(217,45,32,.06)}
    .btn-ghost{background:transparent}
    .btn-lg{padding:12px 20px;font-size:15px;border-radius:14px}
    .ok-hero{display:flex;gap:18px;align-items:center;padding:18px;border-radius:18px;background:linear-gradient(135deg,rgba(18,161,80,.12),rgba(6,182,212,.08));border:1px solid rgba(18,161,80,.3)}
    .ok-hero .big{width:56px;height:56px;border-radius:18px;display:grid;place-items:center;background:var(--good);color:#fff;flex:none}
    .ok-hero .grow{flex:1}.ok-hero h3{margin:0;font-size:18px}.ok-hero p{margin:2px 0 0;color:var(--mute);font-size:14px}
    .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
    .card{border-radius:16px;padding:14px 16px 14px 20px;background:var(--soft);border:1px solid var(--line);position:relative;overflow:hidden}
    .card::before{content:"";position:absolute;inset:0 auto 0 0;width:5px;background:var(--info)}
    .card.good::before{background:var(--good)}.card.warn::before{background:var(--warn)}.card.acc::before{background:linear-gradient(var(--acc),var(--acc2))}
    .card .ct{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--mute)}
    .card .cv{font-size:18px;font-weight:800;margin:6px 0 2px}
    .card .cs{font-size:12.5px;color:var(--mute)}
    .danger-zone{border:1px dashed rgba(217,45,32,.4);border-radius:16px;padding:16px;display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap}
    .danger-zone p{margin:2px 0 0;color:var(--mute);font-size:13.5px;max-width:620px}
    .note{color:var(--mute);font-size:13.5px}
    .spin{width:18px;height:18px;border-radius:50%;border:2.5px solid currentColor;border-right-color:transparent;display:inline-block;animation:sp .8s linear infinite;vertical-align:middle}
    @keyframes sp{to{transform:rotate(360deg)}}
    .toasts{position:fixed;top:14px;right:14px;z-index:9999;display:flex;flex-direction:column;gap:10px}
    .toast{display:flex;gap:12px;align-items:flex-start;min-width:260px;max-width:400px;padding:12px 14px;border-radius:14px;background:var(--card);color:var(--ink);border:1px solid var(--line);box-shadow:var(--shadow)}
    .toast .ti{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;color:#fff;background:var(--info);font-weight:800}
    .toast.success .ti{background:var(--good)}.toast.error .ti{background:var(--bad)}.toast.warn .ti{background:var(--warn)}
    footer.foot{max-width:1180px;margin:0 auto;padding:0 16px 30px;color:var(--mute);font-size:12.5px;display:flex;justify-content:space-between;flex-wrap:wrap}
  </style>
</head>
<body>
  <header class="hero">
    <div class="in">
      <div class="brand">
        <div class="logo">
          <svg class="ic" viewBox="0 0 24 24"><path d="M12 3a5 5 0 0 1 5 5c0 2.2-1.5 4.2-3.5 4.8V21h-3v-8.2C8.5 12.2 7 10.2 7 8a5 5 0 0 1 5-5z"/></svg>
        </div>
        <div><b>Dyson Smart Home</b><small>Homebridge Child Bridge · Localhost Secured</small></div>
      </div>
      <h1>Pairing &amp; device</h1>
      <div class="sub">Sign in with your MyDyson 2FA code to automatically discover your Dyson on Wi-Fi and pair it right into Homebridge—just like pairing your Sony TV.</div>
      <div class="chips" id="h-chips"><span class="chip"><span class="spin"></span> Connecting…</span></div>
    </div>
  </header>

  <nav class="tabs">
    <div class="in">
      <a href="/pair" class="active">Pairing &amp; device</a>
      <a href="#devices-card">Devices on Wi-Fi</a>
    </div>
  </nav>

  <main>
    <section class="panel hidden" id="paired-card">
      <div class="ok-hero">
        <div class="big"><svg class="ic" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
        <div class="grow">
          <h3 id="ok-title">Paired</h3>
          <p id="ok-sub">Your Dyson is authenticated, auto-configured in Homebridge, and live in the Dyson Smart Home Bridge.</p>
        </div>
        <button class="btn btn-primary" id="scan-ips-btn" type="button">Scan Wi-Fi IP</button>
      </div>
    </section>

    <section class="panel" id="wizard-card">
      <div class="ph">
        <div class="si"><svg class="ic" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M15 8l2 2"/></svg></div>
        <div class="grow">
          <h2>Pair with MyDyson</h2>
          <p>One-time step: request your 6-digit email code, enter it below, and the plugin automatically finds your Dyson's IP and saves everything into Homebridge.</p>
        </div>
      </div>

      <div class="steps">
        <div class="step act" id="st1"><div class="n">1</div><div><b>Plug in Dyson on Wi-Fi</b><span>Keep it connected in the MyDyson app on the same home Wi-Fi.</span></div></div>
        <div class="step" id="st2"><div class="n">2</div><div><b>Request 2FA code</b><span>Enter your MyDyson email to get a 6-digit code.</span></div></div>
        <div class="step" id="st3"><div class="n">3</div><div><b>Type code &amp; pair</b><span>Auto-discovers IP and saves directly to Homebridge.</span></div></div>
      </div>

      <div id="step1-box">
        <div class="form-grid">
          <div>
            <label class="lb" for="country">Country</label>
            <select class="inp" id="country">
              <option value="CA">CA — Canada</option>
              <option value="US">US — United States</option>
              <option value="GB">GB — United Kingdom</option>
              <option value="AU">AU — Australia</option>
              <option value="DE">DE — Germany</option>
              <option value="FR">FR — France</option>
            </select>
          </div>
          <div>
            <label class="lb" for="email">MyDyson Email</label>
            <input class="inp" id="email" type="email" placeholder="name@example.com" autocomplete="off" />
          </div>
        </div>
        <div style="display:flex;justify-content:center;margin-top:18px">
          <button id="send-code-btn" class="btn btn-primary btn-lg" type="button">Send 2FA Code</button>
        </div>
      </div>

      <div id="step2-box" class="hidden" style="max-width:520px;margin:18px auto 0">
        <div id="otp-wrap">
          <label class="lb" style="text-align:center">6-Digit Email Verification Code</label>
          <div class="otp" id="otp">
            <input inputmode="numeric" maxlength="1" aria-label="Digit 1" />
            <input inputmode="numeric" maxlength="1" aria-label="Digit 2" />
            <input inputmode="numeric" maxlength="1" aria-label="Digit 3" />
            <input inputmode="numeric" maxlength="1" aria-label="Digit 4" />
            <input inputmode="numeric" maxlength="1" aria-label="Digit 5" />
            <input inputmode="numeric" maxlength="1" aria-label="Digit 6" />
          </div>
        </div>
        <div style="margin-top:12px">
          <label class="lb" for="password">MyDyson Password</label>
          <input class="inp" id="password" type="password" placeholder="••••••••••••" autocomplete="off" />
        </div>
        <div style="display:flex;gap:10px;justify-content:center;margin-top:18px;flex-wrap:wrap">
          <button id="back-btn" class="btn btn-ghost" type="button">Back</button>
          <button id="verify-btn" class="btn btn-good btn-lg" type="button">Pair Dyson Automatically</button>
        </div>
      </div>
    </section>

    <section class="panel" id="devices-card">
      <div class="ph">
        <div class="si"><svg class="ic" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg></div>
        <div class="grow"><h2>Devices</h2><p>Configured Dyson fans, purifiers, heaters &amp; humidifiers on this bridge.</p></div>
        <button class="btn btn-ghost" id="refresh-btn" type="button">Refresh</button>
      </div>
      <div class="cards" id="dev-cards">
        <div class="card"><div class="ct">Status</div><div class="cv">Not paired yet</div><div class="cs">Use the pairing card above to connect your Dyson in one click.</div></div>
      </div>
    </section>

    <section class="panel hidden" id="danger-card">
      <div class="danger-zone">
        <div>
          <b style="color:var(--bad)">Reset Dyson pairing</b>
          <p>Removes stored Dyson credentials from your local Homebridge config so you can pair fresh.</p>
        </div>
        <button class="btn btn-danger" id="unpair-btn" type="button">Remove Dyson pairing</button>
      </div>
    </section>
  </main>

  <footer class="foot">
    <span>Dyson Smart Home Pairing UI · Bound strictly to 127.0.0.1 (this computer only)</span>
    <span>No manual credential copy-paste required</span>
  </footer>

  <script>
  (function () {
    'use strict';
    var $ = function (id) { return document.getElementById(id); };
    var esc = function (s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); };
    var challengeId = '';
    var authMode = '2fa';
    var otp = Array.prototype.slice.call(document.querySelectorAll('#otp input'));

    var toastBox = null;
    function toast(kind, title, msg) {
      if (!toastBox) { toastBox = document.createElement('div'); toastBox.className = 'toasts'; document.body.appendChild(toastBox); }
      var t = document.createElement('div');
      t.className = 'toast ' + kind;
      t.innerHTML = '<div class="ti">' + (kind === 'error' ? '!' : '✓') + '</div><div><b>' + esc(title) + '</b><div style="font-size:13px;color:var(--mute)">' + esc(msg) + '</div></div>';
      toastBox.appendChild(t);
      setTimeout(function () { t.remove(); }, 5000);
    }

    function step(n) {
      [1, 2, 3].forEach(function (i) {
        $('st' + i).classList.toggle('act', i === n);
        $('st' + i).classList.toggle('done', i < n);
      });
    }

    otp.forEach(function (inp, idx) {
      inp.addEventListener('input', function () {
        inp.value = inp.value.replace(/\\D/g, '').slice(-1);
        if (inp.value && otp[idx + 1]) otp[idx + 1].focus();
      });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Backspace' && !inp.value && otp[idx - 1]) otp[idx - 1].focus();
      });
      inp.addEventListener('paste', function (e) {
        var txt = (e.clipboardData || window.clipboardData).getData('text').replace(/\\D/g, '').slice(0, 6);
        if (!txt) return;
        e.preventDefault();
        otp.forEach(function (o, i) { o.value = txt[i] || ''; });
        otp[Math.min(txt.length, 5)].focus();
      });
    });

    function fetchJson(u, opts) {
      opts = opts || {};
      opts.cache = 'no-store';
      return fetch(u, opts).then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok || j.success === false) throw new Error(j.message || ('HTTP ' + r.status));
          return j;
        });
      });
    }

    function render(s) {
      var devs = s.devices || [];
      var paired = devs.length > 0;
      $('paired-card').classList.toggle('hidden', !paired);
      $('danger-card').classList.toggle('hidden', !paired);
      $('wizard-card').classList.toggle('hidden', paired);

      $('h-chips').innerHTML =
        '<span class="chip ' + (paired ? 'on' : 'bad') + '"><span class="dot"></span>' + (paired ? ('Paired · ' + devs.length + (devs.length === 1 ? ' device' : ' devices')) : 'Pairing required') + '</span>' +
        '<span class="chip on">127.0.0.1 only (Localhost Locked)</span>';

      if (!devs.length) {
        $('dev-cards').innerHTML = '<div class="card warn"><div class="ct">Dyson</div><div class="cv">No Dyson paired yet</div><div class="cs">Enter your MyDyson email above to pair automatically.</div></div>';
        return;
      }

      $('ok-title').textContent = 'Paired (' + devs.map(function (d) { return d.name || d.serialNumber; }).join(', ') + ')';
      $('dev-cards').innerHTML = devs.map(function (d) {
        var hasIp = Boolean(d.ipAddress);
        return '<div class="card ' + (hasIp ? 'good' : 'warn') + '">' +
          '<div class="ct">Model ' + esc(d.productType || 'Dyson') + '</div>' +
          '<div class="cv">' + esc(d.name || d.serialNumber) + '</div>' +
          '<div class="cs mono">Serial: ' + esc(d.serialNumber) + '</div>' +
          '<div class="cs mono">Wi-Fi IP: ' + esc(d.ipAddress || 'Pending scan — plug in Dyson & click Scan Wi-Fi IP') + '</div>' +
          '<div style="margin-top:10px;display:flex;gap:6px">' +
            '<input class="inp" style="padding:6px 10px;font-size:13px" id="ip-' + esc(d.serialNumber) + '" value="' + esc(d.ipAddress || '') + '" placeholder="192.168.1.x" />' +
            '<button class="btn" type="button" data-save-ip="' + esc(d.serialNumber) + '">Save IP</button>' +
          '</div>' +
        '</div>';
      }).join('');

      document.querySelectorAll('[data-save-ip]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var sn = btn.getAttribute('data-save-ip');
          var val = $('ip-' + sn).value.trim();
          fetchJson('/api/set-ip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serialNumber: sn, ipAddress: val }) })
            .then(function (r) { render(r); toast('success', 'IP Saved', 'Updated Dyson Wi-Fi IP address.'); })
            .catch(function (e) { toast('error', 'Invalid IP', e.message); });
        });
      });
    }

    $('email').addEventListener('focus', function () { step(2); });

    $('send-code-btn').addEventListener('click', function () {
      var email = $('email').value.trim();
      var country = $('country').value;
      if (!email) return toast('warn', 'Email needed', 'Enter your MyDyson account email.');
      var btn = $('send-code-btn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> Sending code…';
      fetchJson('/api/request-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ country: country, email: email })
      }).then(function (r) {
        authMode = r.mode || '2fa';
        challengeId = r.challengeId || '';
        $('step1-box').classList.add('hidden');
        $('step2-box').classList.remove('hidden');
        $('otp-wrap').classList.toggle('hidden', authMode !== '2fa');
        step(3);
        if (authMode === '2fa') {
          toast('success', 'Check your email', 'Enter the 6-digit Dyson verification code and your password.');
          otp[0].focus();
        } else {
          toast('success', 'Account verified', 'Enter your MyDyson password to finish pairing.');
          $('password').focus();
        }
      }).catch(function (e) {
        toast('error', 'Could not request code', e.message);
      }).finally(function () {
        btn.disabled = false;
        btn.textContent = 'Send 2FA Code';
      });
    });

    $('back-btn').addEventListener('click', function () {
      $('step2-box').classList.add('hidden');
      $('step1-box').classList.remove('hidden');
      step(2);
    });

    $('verify-btn').addEventListener('click', function () {
      var code = otp.map(function (i) { return i.value; }).join('');
      var password = $('password').value;
      if (authMode === '2fa' && !/^\\d{6}$/.test(code)) return toast('warn', 'Code incomplete', 'Enter all 6 digits from your Dyson email.');
      if (!password) return toast('warn', 'Password needed', 'Enter your MyDyson password.');
      var btn = $('verify-btn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> Discovering on Wi-Fi &amp; Pairing…';
      fetchJson('/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          country: $('country').value,
          email: $('email').value.trim(),
          password: password,
          otpCode: code,
          challengeId: challengeId,
          mode: authMode
        })
      }).then(function (r) {
        $('password').value = '';
        otp.forEach(function (o) { o.value = ''; });
        render(r);
        toast('success', 'Paired!', 'Saved ' + (r.devices ? r.devices.length : 0) + ' Dyson device(s) directly to Homebridge.');
      }).catch(function (e) {
        toast('error', 'Pairing failed', e.message);
      }).finally(function () {
        btn.disabled = false;
        btn.textContent = 'Pair Dyson Automatically';
      });
    });

    $('scan-ips-btn').addEventListener('click', function () {
      var btn = $('scan-ips-btn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> Scanning Wi-Fi…';
      fetchJson('/api/discover-ips', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function (r) { render(r); toast('success', 'Scan complete', 'Updated Dyson Wi-Fi addresses.'); })
        .catch(function (e) { toast('error', 'Scan error', e.message); })
        .finally(function () { btn.disabled = false; btn.textContent = 'Scan Wi-Fi IP'; });
    });

    $('refresh-btn').addEventListener('click', function () {
      fetchJson('/api/status').then(render).catch(function (e) { toast('error', 'Error', e.message); });
    });

    $('unpair-btn').addEventListener('click', function () {
      if (!confirm('Remove Dyson pairing from Homebridge?')) return;
      fetchJson('/api/unpair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function (r) {
          $('step2-box').classList.add('hidden');
          $('step1-box').classList.remove('hidden');
          step(1);
          render(r);
          toast('success', 'Removed', 'Dyson pairing cleared.');
        })
        .catch(function (e) { toast('error', 'Error', e.message); });
    });

    fetchJson('/api/status').then(render).catch(function (e) { toast('error', 'Status error', e.message); });
  })();
  </script>
</body>
</html>`;

function parseStoredDeviceSummary(devCfg) {
  let name = '';
  let productType = '';
  let version = '';
  let mqttPassword = '';
  try {
    const decoded = JSON.parse(Buffer.from(String(devCfg.credentials || '').trim(), 'base64').toString('utf8'));
    name = decoded.Name || decoded.name || '';
    productType = decoded.ProductType || decoded.productType || decoded.connectedConfiguration?.mqtt?.mqttRootTopicLevel || '';
    version = decoded.Version || decoded.version || decoded.connectedConfiguration?.firmware?.version || '';
    mqttPassword = decoded.password || decoded.connectedConfiguration?.mqtt?.password || '';
  } catch {}
  return {
    serialNumber: devCfg.serialNumber || '',
    ipAddress: devCfg.ipAddress || '',
    name: name || devCfg.serialNumber || 'Dyson',
    productType,
    version,
    mqttPassword
  };
}

function CredentialsGeneratorWebsite(platform, options = {}) {
  const website = this;
  website.platform = platform;
  const httpsReq = options.httpsReq !== undefined ? options.httpsReq : loadHttpsRequest();
  const DysonPureCoolDevice = options.DysonPureCoolDevice || loadDysonDeviceClass();
  const discoverFn = options.discoverFn || discoverDysonIpsOnLan;
  const port = Number(platform?.config?.credentialsGeneratorPort) || 48000;

  function getConfigPath() {
    if (options.configPath) return options.configPath;
    if (platform?.api?.user?.configPath) return platform.api.user.configPath();
    return path.join(os.homedir(), '.homebridge', 'config.json');
  }

  function saveDevicesToConfig(nextDevices) {
    const cfgPath = getConfigPath();
    let fullCfg = { platforms: [] };
    if (fs.existsSync(cfgPath)) {
      fullCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
    if (!Array.isArray(fullCfg.platforms)) fullCfg.platforms = [];
    let dPlat = fullCfg.platforms.find(p => p && p.platform === 'DysonPureCoolPlatform');
    if (!dPlat) {
      dPlat = { name: 'Dyson', platform: 'DysonPureCoolPlatform', devices: [] };
      fullCfg.platforms.push(dPlat);
    }
    dPlat.devices = nextDevices;
    const tmp = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(fullCfg, null, 4) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, cfgPath);
    try { fs.chmodSync(cfgPath, 0o600); } catch {}
    platform.config.devices = nextDevices;
  }

  function syncLiveDevices() {
    if (!DysonPureCoolDevice || !Array.isArray(platform.config.devices)) return;
    if (Array.isArray(platform.devices)) {
      for (const existing of platform.devices) {
        try { existing.shutdown(); } catch {}
      }
      platform.devices = [];
    }
    for (const devCfg of platform.config.devices) {
      if (!devCfg.credentials || !devCfg.ipAddress) continue;
      const info = parseStoredDeviceSummary(devCfg);
      if (!info.serialNumber || !info.mqttPassword) continue;
      try {
        platform.devices.push(new DysonPureCoolDevice(
          platform,
          info.name,
          info.serialNumber,
          info.productType,
          info.version,
          info.mqttPassword,
          devCfg
        ));
      } catch (err) {
        platform.log?.warn?.(`Could not initialize Dyson device ${info.serialNumber}: ${err.message || err}`);
      }
    }
  }

  function statusPayload() {
    const list = Array.isArray(platform?.config?.devices) ? platform.config.devices : [];
    return {
      success: true,
      devices: list.map(d => {
        const s = parseStoredDeviceSummary(d);
        return {
          serialNumber: s.serialNumber,
          ipAddress: s.ipAddress,
          name: s.name,
          productType: s.productType,
          version: s.version
        };
      })
    };
  }

  function sendJson(res, statusCode, obj) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(JSON.stringify(obj));
  }

  website.server = http.createServer((req, res) => {
    if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHostHeader(req.headers.host, port)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: localhost access only.');
      return;
    }
    if (req.method === 'POST' && !isAllowedOrigin(req.headers.origin, port)) {
      return sendJson(res, 403, { success: false, message: 'Cross-origin request blocked.' });
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname || '/';
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/discover')) {
      res.writeHead(302, { Location: '/pair' });
      res.end();
      return;
    }
    if (req.method === 'GET' && pathname === '/pair') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(UI_HTML);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, statusPayload());
    }

    if (req.method === 'POST') {
      let raw = '';
      req.on('data', chunk => {
        raw += chunk;
        if (raw.length > 16384) req.destroy();
      });
      req.on('end', async () => {
        try {
          const body = raw ? JSON.parse(raw) : {};

          if (pathname === '/api/request-code') {
            const country = String(body.country || 'CA').trim().toUpperCase();
            const email = String(body.email || '').trim();
            if (!/^[A-Z]{2}$/.test(country) || !email.includes('@')) {
              return sendJson(res, 400, { success: false, message: 'Valid 2-letter country code and email are required.' });
            }
            await dysonApiCall(httpsReq, {
              uri: 'https://appapi.cp.dyson.com/v1/provisioningservice/application/Android/version',
              method: 'GET',
              headers: { 'User-Agent': 'android client' },
              rejectUnauthorized: false
            }).catch(() => {});

            const stRes = await dysonApiCall(httpsReq, {
              uri: `https://appapi.cp.dyson.com/v3/userregistration/email/userstatus?country=${country}`,
              method: 'POST',
              headers: { 'User-Agent': 'android client' },
              json: { Email: email },
              rejectUnauthorized: false
            });
            if (stRes.statusCode === 429) {
              return sendJson(res, 429, { success: false, message: 'Too many Dyson API requests. Wait a minute and try again.' });
            }
            if (stRes.statusCode !== 200 || !stRes.body?.authenticationMethod) {
              return sendJson(res, 400, { success: false, message: 'Could not verify MyDyson account. Check your country and email.' });
            }
            if (stRes.body.authenticationMethod === 'EMAIL_PWD_2FA') {
              const chRes = await dysonApiCall(httpsReq, {
                uri: `https://appapi.cp.dyson.com/v3/userregistration/email/auth?country=${country}`,
                method: 'POST',
                headers: { 'User-Agent': 'android client' },
                json: { Email: email },
                rejectUnauthorized: false
              });
              if (chRes.statusCode !== 200 || !chRes.body?.challengeId) {
                return sendJson(res, 400, { success: false, message: 'Dyson did not issue a 2FA code. Please try again.' });
              }
              return sendJson(res, 200, { success: true, mode: '2fa', challengeId: chRes.body.challengeId });
            }
            return sendJson(res, 200, { success: true, mode: 'password', challengeId: '' });
          }

          if (pathname === '/api/verify') {
            const country = String(body.country || 'CA').trim().toUpperCase();
            const email = String(body.email || '').trim();
            const password = String(body.password || '');
            const otpCode = String(body.otpCode || '').trim();
            const challengeId = String(body.challengeId || '').trim();
            const mode = String(body.mode || '2fa');

            let authHeader = '';
            if (mode === '2fa') {
              const vRes = await dysonApiCall(httpsReq, {
                uri: `https://appapi.cp.dyson.com/v3/userregistration/email/verify?country=${country}`,
                method: 'POST',
                headers: { 'User-Agent': 'android client' },
                json: { Email: email, Password: password, challengeId, otpCode },
                rejectUnauthorized: false
              });
              if (vRes.statusCode !== 200 || !vRes.body?.token || !vRes.body?.tokenType) {
                const msg = vRes.statusCode === 401 ? 'Incorrect password or 2FA verification code.' : `Dyson verification failed (HTTP ${vRes.statusCode}).`;
                return sendJson(res, 400, { success: false, message: msg });
              }
              authHeader = `${vRes.body.tokenType} ${vRes.body.token}`;
            } else {
              const aRes = await dysonApiCall(httpsReq, {
                uri: `https://appapi.cp.dyson.com/v1/userregistration/authenticate?country=${country}`,
                method: 'POST',
                headers: { 'User-Agent': 'android client' },
                json: { Email: email, Password: password },
                rejectUnauthorized: false
              });
              if (aRes.statusCode !== 200 || !aRes.body?.Account || !aRes.body?.Password) {
                return sendJson(res, 400, { success: false, message: 'Invalid MyDyson email or password.' });
              }
              authHeader = 'Basic ' + Buffer.from(`${aRes.body.Account}:${aRes.body.Password}`).toString('base64');
            }

            const mRes = await dysonApiCall(httpsReq, {
              uri: 'https://appapi.cp.dyson.com/v3/manifest',
              method: 'GET',
              headers: { Authorization: authHeader, 'User-Agent': 'android client' },
              json: true,
              rejectUnauthorized: false
            });
            if (mRes.statusCode !== 200 || !Array.isArray(mRes.body)) {
              return sendJson(res, 400, { success: false, message: 'Signed in, but could not fetch Dyson device manifest.' });
            }

            const decrypted = decryptDysonDeviceManifest(mRes.body);
            if (!decrypted.length) {
              return sendJson(res, 400, { success: false, message: 'No Wi-Fi connected Dyson devices were found on this MyDyson account.' });
            }

            const ipMap = await discoverFn(decrypted);
            const prevDevices = Array.isArray(platform?.config?.devices) ? platform.config.devices : [];
            const nextDevices = decrypted.map(d => {
              const prev = prevDevices.find(p => p && p.serialNumber === d.serialNumber) || {};
              return {
                enableAutoModeWhenActivating: false,
                enableOscillationWhenActivating: false,
                enableNightModeWhenActivating: false,
                isNightModeEnabled: false,
                isAutoModeEnabled: true,
                isOscillationEnabled: true,
                isFanSpeedControlEnabled: true,
                isJetFocusEnabled: false,
                isContinuousMonitoringEnabled: false,
                isTemperatureSensorEnabled: true,
                isTemperatureIgnored: false,
                isHumiditySensorEnabled: true,
                isHumidifierEnabled: true,
                isHumidityIgnored: false,
                isAirQualitySensorEnabled: true,
                isAirQualityIgnored: false,
                ...prev,
                serialNumber: d.serialNumber,
                ipAddress: ipMap.get(d.serialNumber) || prev.ipAddress || '',
                credentials: d.credentials
              };
            });

            saveDevicesToConfig(nextDevices);
            syncLiveDevices();
            return sendJson(res, 200, statusPayload());
          }

          if (pathname === '/api/discover-ips') {
            const current = Array.isArray(platform?.config?.devices) ? platform.config.devices : [];
            const parsedDevs = current.map(parseStoredDeviceSummary).filter(d => d.serialNumber && d.mqttPassword);
            const ipMap = await discoverFn(parsedDevs);
            const updated = current.map(d => ({
              ...d,
              ipAddress: ipMap.get(d.serialNumber) || d.ipAddress || ''
            }));
            saveDevicesToConfig(updated);
            syncLiveDevices();
            return sendJson(res, 200, statusPayload());
          }

          if (pathname === '/api/set-ip') {
            const sn = String(body.serialNumber || '').trim();
            const ip = String(body.ipAddress || '').trim();
            if (!isPrivateIpv4(ip)) {
              return sendJson(res, 400, { success: false, message: 'Enter a valid private home Wi-Fi IPv4 address (e.g. 192.168.1.50).' });
            }
            const current = Array.isArray(platform?.config?.devices) ? platform.config.devices : [];
            const idx = current.findIndex(d => d && d.serialNumber === sn);
            if (idx < 0) return sendJson(res, 404, { success: false, message: 'Dyson serial not found.' });
            current[idx] = { ...current[idx], ipAddress: ip };
            saveDevicesToConfig(current);
            syncLiveDevices();
            return sendJson(res, 200, statusPayload());
          }

          if (pathname === '/api/unpair') {
            if (Array.isArray(platform.devices)) {
              for (const dev of platform.devices) {
                try { dev.shutdown(); } catch {}
              }
              platform.devices = [];
            }
            if (Array.isArray(platform.accessories) && platform.accessories.length && platform.api?.unregisterPlatformAccessories) {
              try {
                platform.api.unregisterPlatformAccessories(platform.pluginName, platform.platformName, [...platform.accessories]);
                platform.accessories = [];
              } catch {}
            }
            saveDevicesToConfig([]);
            return sendJson(res, 200, statusPayload());
          }

          return sendJson(res, 404, { success: false, message: 'Unknown endpoint' });
        } catch (err) {
          return sendJson(res, 400, { success: false, message: err.message || 'Request failed' });
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  website.server.on('error', err => {
    platform?.log?.warn?.(`Dyson pairing website could not start on 127.0.0.1:${port}: ${err.message || err}`);
  });

  if (options.autoListen !== false) {
    website.server.listen(port, '127.0.0.1', () => {
      platform?.log?.info?.(`[Dyson] Localhost-only Pairing UI active at http://localhost:${port}/pair`);
    });
  }
}

module.exports = CredentialsGeneratorWebsite;
module.exports.decryptDysonDeviceManifest = decryptDysonDeviceManifest;
module.exports.probeDysonMqttDevice = probeDysonMqttDevice;
module.exports.isLoopbackHostHeader = isLoopbackHostHeader;
module.exports.isAllowedOrigin = isAllowedOrigin;
