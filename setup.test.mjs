import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRAVIA_LOCALHOST_PATCH_MARKER,
  configureSonyBraviaButtons,
  HAP_LOCALHOST_INSECURE_MARKER,
  healCachedAccessoriesList,
  listAdapters,
  mergeSmartHomePlatforms,
  mergeStartupOptions,
  parseCliArgs,
  PATCHED_CAMERA_HANDLER_JS,
  PATCHED_THERMOSTAT_HANDLER_JS,
  resolveHomeDir,
  selectAdapter,
  SONY_BUTTONS_PATCH_MARKER,
  TELUS_PATCH_MARKER,
  transformAdcIndexJs,
  transformBraviaIndexJs,
  transformBraviaLocalhostSecurityJs,
  transformHapServerLocalhostInsecureJs,
  updateBridgeConfig,
  validateNodeVersion,
  writeUpdatedBridgeConfig
} from './setup-lib.mjs';

const require = createRequire(import.meta.url);
const REPO_DIR = path.dirname(fileURLToPath(import.meta.url));

test('validateNodeVersion accepts Node 20+ and distinguishes LTS releases', () => {
  assert.deepEqual(validateNodeVersion('24.10.0'), { major: 24, isLts: true });
  assert.deepEqual(validateNodeVersion('22.14.0'), { major: 22, isLts: true });
  assert.deepEqual(validateNodeVersion('20.18.1'), { major: 20, isLts: true });
  assert.deepEqual(validateNodeVersion('26.13.1'), { major: 26, isLts: false });
  assert.throws(() => validateNodeVersion('18.20.0'), /Node\.js 20/);
  assert.throws(() => validateNodeVersion('invalid'), /Node\.js 20/);
});

test('listAdapters filters virtual/VPN interfaces and prioritizes physical Wi-Fi/Ethernet', () => {
  const adapters = listAdapters({
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    'Cisco AnyConnect': [{ family: 'IPv4', address: '10.250.1.9', internal: false }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.24.16.1', internal: false }],
    utun0: [{ family: 'IPv4', address: '100.64.0.2', internal: false }],
    awdl0: [{ family: 'IPv6', address: 'fe80::1', internal: false }],
    'Ethernet 4': [{ family: 'IPv4', address: '192.168.56.1', internal: false }],
    'Unplugged LAN': [{ family: 'IPv4', address: '169.254.10.20', internal: false }],
    'Wi-Fi': [{ family: 'IPv4', address: '192.168.1.42', internal: false }]
  });

  assert.deepEqual(adapters, [
    { name: 'Wi-Fi', address: '192.168.1.42', likelyVirtual: false },
    { name: 'Ethernet 4', address: '192.168.56.1', likelyVirtual: true }
  ]);
});

test('selectAdapter supports numbers and exact case-insensitive names', () => {
  const adapters = [
    { name: 'Wi-Fi', address: '192.168.1.42', likelyVirtual: false },
    { name: 'en0', address: '192.168.1.43', likelyVirtual: false }
  ];
  assert.equal(selectAdapter(adapters, '1'), 'Wi-Fi');
  assert.equal(selectAdapter(adapters, 'wi-fi'), 'Wi-Fi');
  assert.equal(selectAdapter(adapters, 'EN0'), 'en0');
  for (const bad of ['', '0', '3', '-1', '1.5', 'Wi-Fi; whoami', 'eth9']) {
    assert.throws(() => selectAdapter(adapters, bad));
  }
});

test('parseCliArgs handles --check and --adapter cleanly', () => {
  assert.deepEqual(parseCliArgs([]), { adapter: null, checkOnly: false });
  assert.deepEqual(parseCliArgs(['--check']), { adapter: null, checkOnly: true });
  assert.deepEqual(parseCliArgs(['--adapter', 'Wi-Fi']), { adapter: 'Wi-Fi', checkOnly: false });
  assert.deepEqual(parseCliArgs(['--adapter=en0', '--check']), { adapter: 'en0', checkOnly: true });
  assert.throws(() => parseCliArgs(['--adapter']), /--adapter/);
  assert.throws(() => parseCliArgs(['--adapter=']), /--adapter=/);
  assert.throws(() => parseCliArgs(['--unknown']), /Unknown option/);
});

test('resolveHomeDir preserves normal user home on macOS even under sudo', () => {
  assert.equal(resolveHomeDir('darwin', '/var/root', { SUDO_USER: 'example-user' }), '/Users/example-user');
  assert.equal(resolveHomeDir('darwin', '/var/root', { SUDO_USER: 'root' }), '/var/root');
  assert.equal(resolveHomeDir('darwin', '/var/root', { SUDO_USER: '../etc' }), '/var/root');
  assert.equal(resolveHomeDir('darwin', '/Users/example-user', {}), '/Users/example-user');
  assert.equal(resolveHomeDir('win32', 'C:\\Users\\example-user', { SUDO_USER: 'other' }), 'C:\\Users\\example-user');
});

test('updateBridgeConfig sets ciao advertiser and bind without losing existing config or credentials', () => {
  const original = JSON.stringify({
    bridge: {
      name: 'Homebridge 9F2A',
      username: '0E:42:AA:BB:CC:DD',
      port: 51826,
      pin: '031-45-154',
      advertiser: 'bonjour-hap'
    },
    accessories: [],
    platforms: [
      {
        platform: 'QolsysPanel',
        Name: 'Qolsys Panel',
        Host: '192.168.1.50',
        Port: 12345,
        SecureToken: 'keep-secret',
        UserPinCode: '123400'
      }
    ]
  });

  const updated = JSON.parse(updateBridgeConfig(original, 'Wi-Fi'));
  assert.equal(updated.bridge.name, 'Homebridge 9F2A');
  assert.equal(updated.bridge.username, '0E:42:AA:BB:CC:DD');
  assert.equal(updated.bridge.pin, '031-45-154');
  assert.equal(updated.bridge.advertiser, 'ciao');
  assert.deepEqual(updated.bridge.bind, ['Wi-Fi']);
  assert.equal(updated.platforms[0].SecureToken, 'keep-secret');
});

test('writeUpdatedBridgeConfig writes atomically and cleans up on malformed JSON', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-config-test-'));
  try {
    const validPath = path.join(dir, 'config.json');
    await writeFile(validPath, '{"bridge":{"name":"HB","pin":"111-22-333"},"platforms":[]}');
    await writeUpdatedBridgeConfig(validPath, 'en0');
    const saved = JSON.parse(await readFile(validPath, 'utf8'));
    assert.equal(saved.bridge.advertiser, 'ciao');
    assert.deepEqual(saved.bridge.bind, ['en0']);
    assert.equal(saved.bridge.pin, '111-22-333');

    const badPath = path.join(dir, 'broken.json');
    await writeFile(badPath, '{not-json');
    await assert.rejects(writeUpdatedBridgeConfig(badPath, 'en0'), /not valid JSON/);
    const files = await readdir(dir);
    assert.equal(files.some(name => name.endsWith('.partial')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mergeStartupOptions preserves Accessories tab (insecureMode=true) while adding plugin paths and system CA env', () => {
  const merged = mergeStartupOptions(
    { debugMode: true, env: { CUSTOM_FLAG: 'yes' } },
    { globalModules: 'C:\\Users\\example-user\\AppData\\Roaming\\npm\\node_modules', useSystemCa: true }
  );
  assert.equal(merged.debugMode, true);
  assert.equal(merged.insecureMode, true);
  assert.equal(merged.env.CUSTOM_FLAG, 'yes');
  assert.equal(merged.env.UIX_CUSTOM_PLUGIN_PATH, 'C:\\Users\\example-user\\AppData\\Roaming\\npm\\node_modules');
  assert.equal(merged.env.NODE_PATH, 'C:\\Users\\example-user\\AppData\\Roaming\\npm\\node_modules');
  assert.equal(merged.env.NODE_USE_SYSTEM_CA, '1');
  assert.equal(merged.env.NODE_OPTIONS, '--use-system-ca');

  const sampleHap = `import { EventEmitter } from 'node:events';
export class HAPServer {
    constructor() {
        this.allowInsecureRequest = true;
        this.httpServer = { on() {} };
        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));
    }
    handleConnectionClosed() {}
    req(connection) {
        const maxBodySize = connection.isAuthenticated() || this.allowInsecureRequest ? 1 : 0;
        return maxBodySize;
    }
    handleIdentifyRequest(_connection, _url, _request, _data, response) {
        // POST body is empty
        if (this.accessoryInfo.paired() && !this.allowInsecureRequest) {}
    }
    handlePairSetup(connection) {
        if (!this.allowInsecureRequest && this.accessoryInfo.paired()) {}
    }
    handleAccessories(connection, _url, _request, _data, response) {
        if (!this.allowInsecureRequest && !connection.isAuthenticated()) {}
    }
    handleResource(connection) {
        const authorizationBuffer = Buffer.from('1');
        if (!(this.allowInsecureRequest && authorizationBuffer)) {}
    }
}`;
  const hapPatched = transformHapServerLocalhostInsecureJs(sampleHap);
  assert.ok(hapPatched.includes(HAP_LOCALHOST_INSECURE_MARKER));
  assert.ok(hapPatched.includes("import os from 'node:os';"));
  assert.ok(hapPatched.includes('_allowInsecureForConnection(connection)'));
  assert.ok(hapPatched.includes('!(this._allowInsecureForConnection(connection) && authorizationBuffer'));
  assert.equal(transformHapServerLocalhostInsecureJs(hapPatched), hapPatched);

  // Verify runtime behavior of _allowInsecureForConnection on both loopback/same-host and foreign Wi-Fi IPs
  const evalSrc = hapPatched
    .replace("import { EventEmitter } from 'node:events';", '')
    .replace("import os from 'node:os';", '')
    .replace('export class HAPServer', 'const EventedHTTPServerEvent = {}; class HAPServer') + '\nreturn HAPServer;';
  const HapClass = new Function('os', evalSrc)({
    networkInterfaces: () => ({ en0: [{ address: '192.168.1.42' }] })
  });
  const srv = new HapClass();
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }), true);
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '::ffff:127.0.0.1', localAddress: '::ffff:127.0.0.1' }), true);
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '::1', localAddress: '::1' }), true);
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '192.168.1.42', localAddress: '192.168.1.42' }), true);
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '::ffff:192.168.1.42', localAddress: '0.0.0.0' }), true);
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '192.168.1.99', localAddress: '192.168.1.42' }), false);
  srv.allowInsecureRequest = false;
  assert.equal(srv._allowInsecureForConnection({ remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }), false);
});

test('TELUS plugin patches fix Fahrenheit setpoint No Response and camera WebSocket alerts', () => {
  assert.ok(PATCHED_CAMERA_HANDLER_JS.startsWith(TELUS_PATCH_MARKER));
  assert.ok(PATCHED_THERMOSTAT_HANDLER_JS.startsWith(TELUS_PATCH_MARKER));

  const sampleIndex = `const client = new WebSocket(wsUrl);
            const deviceId = String(\`\${event.UnitId}-\${event.DeviceId}\`);
            const matchesId = (id) => id === deviceId || id.endsWith('/' + deviceId);
            const accessory = this.accessories.find((a) => matchesId(a.context.accID));
            if (false) {}
            else if ((0, Contexts_1.isCamera)(accessory)) {
                if (node_alarm_dot_com_1.CAMERA_EVENT_TYPES.has(EventType)) {
                    this.cameraHandler.statFromWebSocket(accessory, EventType);
                }
                else {
                    this.log.debug(\`WebSocket: unknown camera event type \${EventType} for \${accessory.context.name}\`);
                }
            }`;
  const patched = transformAdcIndexJs(sampleIndex);
  assert.ok(patched.includes("Origin: 'https://www.alarm.com'"));
  assert.ok(patched.includes('rawDevSuffix'));
  assert.ok(!patched.includes('CAMERA_EVENT_TYPES.has(EventType)'));
  assert.equal(transformAdcIndexJs(patched), patched);

  const cached = [
    {
      displayName: 'Home Thermostat',
      context: { targetTemperature: 73.3 },
      services: [{ characteristics: [{ displayName: 'Target Temperature', value: 73.3 }] }]
    }
  ];
  const healed = healCachedAccessoriesList(cached);
  assert.equal(healed.changed, true);
  assert.equal(healed.accessories[0].context.targetTemperature, 23);
  assert.equal(healed.accessories[0].services[0].characteristics[0].value, 23);
});

test('mergeSmartHomePlatforms isolates Sony TVs and Dyson in separate Child Bridges without touching Alarmdotcom', () => {
  let macSeq = 1;
  let portSeq = 53001;
  const makeMac = () => `0E:AA:BB:CC:DD:0${macSeq++}`;
  const makePort = () => portSeq++;

  const baseCfg = {
    bridge: { name: 'Homebridge F5BF', username: '0E:DD:06:31:F5:BF', port: 51826, pin: '384-47-632' },
    platforms: [
      { name: 'Config', port: 8581, platform: 'config' },
      {
        name: 'TELUS Security',
        platform: 'Alarmdotcom',
        username: 'keep-user',
        password: 'keep-password',
        mfaCookie: 'keep-mfa',
        _bridge: { username: '0E:12:1A:16:F9:AB', port: 56521, name: 'TELUS Security Bridge' }
      }
    ]
  };

  const merged1 = mergeSmartHomePlatforms(baseCfg, {
    discoveredSonyTvs: [
      { name: 'Living Room TV', ip: '192.168.10.20', mac: 'aa-bb-cc-11-22-33', modelName: 'XBR-75X800H' }
    ],
    makeMac,
    makePort
  });

  const cfgUi = merged1.platforms.find(p => p.platform === 'config');
  assert.equal(cfgUi.host, '127.0.0.1');
  assert.equal(cfgUi.auth, 'form');

  const adc = merged1.platforms.find(p => p.platform === 'Alarmdotcom');
  assert.deepEqual(adc, baseCfg.platforms[1]);

  const bravia1 = merged1.platforms.find(p => p.platform === 'BraviaPlatform');
  assert.equal(bravia1.autoscan, true);
  assert.equal(bravia1._bridge.name, 'Sony Bravia TV Bridge');
  assert.equal(bravia1.tvs.length, 1);
  assert.equal(bravia1.tvs[0].ip, '192.168.10.20');
  assert.equal(bravia1.tvs[0].mac, 'AA:BB:CC:11:22:33');
  assert.equal(bravia1.tvs[0].serverPort, 8999);
  assert.equal(bravia1.tvs[0].externalaccessory, true);

  const dyson1 = merged1.platforms.find(p => p.platform === 'DysonPureCoolPlatform');
  assert.equal(dyson1._bridge.name, 'Dyson Smart Home Bridge');
  assert.equal(dyson1.credentialsGeneratorPort, 48000);
  assert.deepEqual(dyson1.devices, []);

  const whirlpool1 = merged1.platforms.find(p => p.platform === 'WhirlpoolLaundryPlatform');
  assert.equal(whirlpool1._bridge.name, 'Whirlpool Laundry Bridge');
  assert.equal(whirlpool1.pairingPort, 48001);
  assert.equal(whirlpool1.brand, 'whirlpool');
  assert.equal(whirlpool1.region, 'US');

  // Second run when a 2nd Sony TV is powered on merges cleanly with unique serverPort 8998 and keeps Child Bridge IDs.
  const merged2 = mergeSmartHomePlatforms(merged1, {
    discoveredSonyTvs: [
      { name: 'Living Room TV', ip: '192.168.10.20', mac: 'aa:bb:cc:11:22:33' },
      { name: 'Guest TV', ip: '192.168.10.25', mac: 'aa:bb:cc:44:55:66' }
    ],
    makeMac,
    makePort
  });
  const bravia2 = merged2.platforms.find(p => p.platform === 'BraviaPlatform');
  assert.equal(bravia2._bridge.username, bravia1._bridge.username);
  assert.equal(bravia2.tvs.length, 2);
  assert.equal(bravia2.tvs[1].name, 'Guest TV');
  assert.equal(bravia2.tvs[1].serverPort, 8998);
  assert.equal(bravia2.tvs[1].externalaccessory, true);
  assert.equal(merged2.platforms.find(p => p.platform === 'WhirlpoolLaundryPlatform')._bridge.username, whirlpool1._bridge.username);
});

test('configureSonyBraviaButtons and transformBraviaIndexJs enable/disable individual Sony controls safely', () => {
  const baseCfg = {
    bridge: { name: 'Homebridge F5BF', username: '0E:DD:06:31:F5:BF', port: 51826, pin: '384-47-632' },
    platforms: [
      {
        name: 'TELUS Security',
        platform: 'Alarmdotcom',
        username: 'keep-user',
        password: 'keep-password',
        mfaCookie: 'keep-mfa',
        _bridge: { username: '0E:12:1A:16:F9:AB', port: 56521, name: 'TELUS Security Bridge' }
      },
      {
        name: 'Sony Bravia TV',
        platform: 'BraviaPlatform',
        autoscan: true,
        tvs: [
          { name: 'Primary TV', ip: '192.168.10.20', serverPort: 8999, externalaccessory: true, soundoutput: 'speaker' },
          { name: 'Secondary TV', ip: '192.168.10.21', serverPort: 8998, externalaccessory: true, soundoutput: 'speaker' }
        ],
        _bridge: { username: '0E:4A:8C:21:9B:3D', port: 54821, name: 'Sony Bravia TV Bridge' }
      }
    ]
  };

  const enabled = configureSonyBraviaButtons(baseCfg, { enable: true });
  assert.deepEqual(enabled.platforms[0], baseCfg.platforms[0]);
  const enabledTvs = enabled.platforms[1].tvs;
  for (const tv of enabledTvs) {
    assert.equal(tv.volumeAccessory, true);
    assert.equal(tv.volumeAccessoryType, 'fan');
    assert.equal(tv.muteSwitch, true);
    assert.equal(tv.volumeUI, true);
    assert.equal(tv.functionsAccessory, true);
  }

  const disabled = configureSonyBraviaButtons(enabled, { enable: false });
  for (const tv of disabled.platforms[1].tvs) {
    assert.equal(tv.volumeAccessory, false);
    assert.equal(tv.muteSwitch, false);
    assert.equal(tv.functionsAccessory, false);
    assert.equal(tv.externalaccessory, true);
  }

  const sampleBraviaJs = `const VIRTUAL_INPUTS = [
  { name: 'Teletext', uri: 'ircc:Teletext' },
];
const IRCC_FALLBACK = {
  Teletext: 'AAAAAQAAAAEAAAA/Aw==',
};
class SonyTV {
  _initSideAccessories() {
    if (!this.appsAccessory && !this.recordingsAccessory && !this.functionsAccessory) return;
    const full = this._readFullScanCache();
    const selUris = this.getSelectedChannelUris();
    const picked = selUris.length ? this.getSelectedChannelsFromList(full, selUris) : full;
    this._refreshSideAccessories(full, picked);
  }
  scan(keys, v) {
    if (keys && !keys[key]) return;
    if (this.power) this.sendRemoteFunction(key);
  }
}`;
  const patched = transformBraviaIndexJs(sampleBraviaJs);
  assert.ok(patched.startsWith(SONY_BUTTONS_PATCH_MARKER));
  for (const expected of [
    "uri: 'ircc:Up'",
    "uri: 'ircc:Down'",
    "uri: 'ircc:Left'",
    "uri: 'ircc:Right'",
    "uri: 'ircc:Confirm'",
    "uri: 'ircc:Return'",
    "uri: 'ircc:VolumeUp'",
    "uri: 'ircc:VolumeDown'",
    "uri: 'ircc:Mute'",
    "uri: 'ircc:Play'",
    "uri: 'ircc:Pause'",
    "uri: 'ircc:Rewind'",
    "uri: 'ircc:Forward'",
    '!v.alwaysButton',
    "String(c[1] || '').indexOf('ircc:') === 0"
  ]) {
    assert.ok(patched.includes(expected), `Missing ${expected}`);
  }
  assert.ok(!patched.includes('if (this.power) this.sendRemoteFunction(key);'));
  assert.equal(transformBraviaIndexJs(patched), patched);

  const sampleWeb = `${patched}
class WebPart {
  startWebServer() {
    this.webServer = http.createServer((req, res) => {
      res.end('ok');
    });
    this.webServer.listen(this.channelSelectorPort, '0.0.0.0', () => {});
  }
}`;
  const secPatched = transformBraviaLocalhostSecurityJs(sampleWeb);
  assert.ok(secPatched.includes(BRAVIA_LOCALHOST_PATCH_MARKER));
  assert.ok(secPatched.includes("listen(this.channelSelectorPort, '127.0.0.1'"));
  assert.ok(secPatched.includes('Forbidden: localhost access only.'));
  assert.equal(transformBraviaLocalhostSecurityJs(secPatched), secPatched);
  assert.equal(transformBraviaIndexJs(secPatched), secPatched);
});

test('Whirlpool Laundry plugin encrypts credentials at rest, parses HTTP & AWS IoT states, and enforces localhost-only pairing', async () => {
  const {
    EncryptedVault,
    createSignedHeaders,
    createSignedMqttUrl,
    parseAwsLaundryState,
    parseHttpLaundryState
  } = require('./plugins/homebridge-whirlpool-laundry/lib/whirlpool-client.js');
  const { isLoopbackHostHeader, isAllowedOrigin } = require('./plugins/homebridge-whirlpool-laundry/index.js');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'whirlpool-vault-test-'));
  try {
    const vault = new EncryptedVault(tmpDir);
    vault.save({ email: 'owner@example.com', password: 'example-password', refreshToken: 'tok-123' });
    const rawCipher = await readFile(path.join(tmpDir, 'session.enc.json'), 'utf8');
    assert.ok(!rawCipher.includes('example-password'));
    assert.ok(!rawCipher.includes('tok-123'));
    const loaded = vault.load();
    assert.equal(loaded.email, 'owner@example.com');
    assert.equal(loaded.password, 'example-password');
    vault.clear();
    assert.equal(vault.load(), null);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // SigV4 URL puts X-Amz-Security-Token after X-Amz-Signature
  const signedUrl = createSignedMqttUrl({
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    sessionToken: 'AQoDYXdzEJr...token',
    host: 'wt.applianceconnect.net',
    region: 'us-east-2'
  }, new Date('2026-12-29T12:00:00Z'));
  assert.ok(signedUrl.startsWith('wss://wt.applianceconnect.net/mqtt?'));
  assert.ok(signedUrl.indexOf('X-Amz-Signature=') < signedUrl.indexOf('X-Amz-Security-Token='));

  const headers = createSignedHeaders({
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    sessionToken: 'session-tok',
    host: 'iot.us-east-2.amazonaws.com',
    uri: '/things/WPR123',
    region: 'us-east-2'
  }, new Date('2026-12-29T12:00:00Z'));
  assert.ok(headers.Authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261229/us-east-2/iot/aws4_request'));

  // HTTP 6th Sense Washer & Dryer parsing
  const httpWasher = parseHttpLaundryState('washer', {
    attributes: {
      Online: { value: '1' },
      Cavity_CycleStatusMachineState: { value: '7' },
      WashCavity_CycleStatusRinsing: { value: '1' },
      Cavity_TimeStatusEstTimeRemaining: { value: '1800' },
      Cavity_OpStatusDoorOpen: { value: '0' }
    }
  });
  assert.equal(httpWasher.isRunning, true);
  assert.equal(httpWasher.phase, 'rinsing');
  assert.equal(httpWasher.timeRemainingSec, 1800);
  assert.equal(httpWasher.doorOpen, false);

  // AWS IoT Washer & Dryer parsing
  const awsDryer = parseAwsLaundryState('dryer', {
    dryer: {
      applianceState: 'running',
      currentPhase: 'dry',
      doorStatus: 'closed',
      drumLight: true,
      cycleTime: { state: 'running', timeComplete: 2000 }
    }
  }, true, 1100);
  assert.equal(awsDryer.isRunning, true);
  assert.equal(awsDryer.phase, 'dry');
  assert.equal(awsDryer.timeRemainingSec, 900);
  assert.equal(awsDryer.drumLightOn, true);

  // Localhost Host & Origin guards
  assert.equal(isLoopbackHostHeader('localhost:48001', 48001), true);
  assert.equal(isLoopbackHostHeader('127.0.0.1:48001', 48001), true);
  assert.equal(isLoopbackHostHeader('192.168.1.50:48001', 48001), false);
  assert.equal(isLoopbackHostHeader('evil.example.com', 48001), false);
  assert.equal(isAllowedOrigin('http://localhost:48001', 48001), true);
  assert.equal(isAllowedOrigin('https://evil.example.com', 48001), false);
});

test('Dyson Bravia-style pairing portal decrypts manifest, auto-saves to config.json, and blocks non-localhost access', async () => {
  const CredentialsGeneratorWebsite = require('./plugins/dyson-pair-ui/credentials-generator-website.js');
  const { decryptDysonDeviceManifest } = CredentialsGeneratorWebsite;

  const key = Uint8Array.from(Array(32), (_, idx) => idx + 1);
  const iv = new Uint8Array(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encryptedBroker = cipher.update(JSON.stringify({ apPasswordHash: 'mqtt-secret-hash' }), 'utf8', 'base64') + cipher.final('base64');

  const manifestSample = [{
    serialNumber: 'DYSON-CA-TEST0001',
    name: 'Bedroom Purifier',
    productType: '438',
    version: '21.04.03',
    connectedConfiguration: {
      mqtt: { localBrokerCredentials: encryptedBroker, mqttRootTopicLevel: '438' },
      firmware: { version: '21.04.03' }
    }
  }];

  const parsed = decryptDysonDeviceManifest(manifestSample);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].serialNumber, 'DYSON-CA-TEST0001');
  assert.equal(parsed[0].mqttPassword, 'mqtt-secret-hash');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dyson-pair-ui-test-'));
  let site = null;
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    await writeFile(cfgPath, JSON.stringify({
      platforms: [{ name: 'Dyson', platform: 'DysonPureCoolPlatform', devices: [] }]
    }, null, 2));

    const fakePlatform = {
      config: { credentialsGeneratorPort: 0, devices: [] },
      devices: [],
      accessories: [],
      log: { info() {}, warn() {}, debug() {} }
    };

    const mockHttps = (opts, cb) => {
      if (opts.uri.includes('/version')) return cb(null, { statusCode: 200 }, { ok: true });
      if (opts.uri.includes('/userstatus')) return cb(null, { statusCode: 200 }, { accountStatus: 'ACTIVE', authenticationMethod: 'EMAIL_PWD_2FA' });
      if (opts.uri.includes('/email/auth')) return cb(null, { statusCode: 200 }, { challengeId: 'ch-999' });
      if (opts.uri.includes('/email/verify')) return cb(null, { statusCode: 200 }, { account: 'acct-1', token: 'tok-1', tokenType: 'Bearer' });
      if (opts.uri.includes('/v3/manifest')) return cb(null, { statusCode: 200 }, manifestSample);
      return cb(new Error('unexpected uri'));
    };

    let instantiatedCount = 0;
    function FakeDysonDevice() {
      instantiatedCount++;
      this.shutdown = () => {};
    }

    site = new CredentialsGeneratorWebsite(fakePlatform, {
      autoListen: false,
      configPath: cfgPath,
      httpsReq: mockHttps,
      DysonPureCoolDevice: FakeDysonDevice,
      discoverFn: async () => new Map([['DYSON-CA-TEST0001', '192.168.10.77']])
    });

    await new Promise(resolve => site.server.listen(0, '127.0.0.1', resolve));
    const port = site.server.address().port;
    fakePlatform.config.credentialsGeneratorPort = port;

    // Re-create bound to the known port so Host validation matches port
    await new Promise(resolve => site.server.close(resolve));
    site = new CredentialsGeneratorWebsite(fakePlatform, {
      autoListen: false,
      configPath: cfgPath,
      httpsReq: mockHttps,
      DysonPureCoolDevice: FakeDysonDevice,
      discoverFn: async () => new Map([['DYSON-CA-TEST0001', '192.168.10.77']])
    });
    await new Promise(resolve => site.server.listen(port, '127.0.0.1', resolve));

    const pairHtmlRes = await fetch(`http://localhost:${port}/pair`);
    assert.equal(pairHtmlRes.status, 200);
    const html = await pairHtmlRes.text();
    assert.ok(html.includes('Pair Dyson Automatically'));

    // Cross-origin POST must be rejected with 403
    const badOriginRes = await fetch(`http://localhost:${port}/api/request-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example' },
      body: JSON.stringify({ country: 'CA', email: 'user@example.com' })
    });
    assert.equal(badOriginRes.status, 403);

    // Step 1 -> Step 2 full auto-pair flow
    const step1 = await (await fetch(`http://localhost:${port}/api/request-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${port}` },
      body: JSON.stringify({ country: 'CA', email: 'user@example.com' })
    })).json();
    assert.equal(step1.challengeId, 'ch-999');

    const step2 = await (await fetch(`http://localhost:${port}/api/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${port}` },
      body: JSON.stringify({
        country: 'CA',
        email: 'user@example.com',
        password: 'example-password',
        otpCode: '123456',
        challengeId: 'ch-999',
        mode: '2fa'
      })
    })).json();
    assert.equal(step2.success, true);
    assert.equal(step2.devices.length, 1);
    assert.equal(step2.devices[0].ipAddress, '192.168.10.77');
    assert.equal(step2.devices[0].credentials, undefined); // never leaked to browser
    assert.equal(instantiatedCount, 1);

    const savedCfg = JSON.parse(await readFile(cfgPath, 'utf8'));
    assert.equal(savedCfg.platforms[0].devices[0].ipAddress, '192.168.10.77');
    assert.ok(savedCfg.platforms[0].devices[0].credentials.length > 20);
  } finally {
    if (site?.server) {
      try { await new Promise(r => site.server.close(r)); } catch {}
    }
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('repository files stay strictly generic without personal emails, credentials, or device MACs', async () => {
  async function collectFiles(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '__pycache__') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...(await collectFiles(full)));
      else out.push(full);
    }
    return out;
  }

  const forbidden = [
    /@gmail\.com/i,
    /jibril\.abdulkadir/i,
    /groupinfra/i,
    /CA-L8LNG4J3/i,
    /0E:DD:06:31:F5:BF/i,
    /44:E4:EE:/i,
    /twoFactorAuthenticationId=/i
  ];

  const files = await collectFiles(REPO_DIR);
  for (const fp of files) {
    if (path.resolve(fp) === path.resolve(fileURLToPath(import.meta.url))) continue;
    const text = await readFile(fp, 'utf8');
    for (const rx of forbidden) {
      assert.equal(rx.test(text), false, `Found non-generic pattern ${rx} in ${path.relative(REPO_DIR, fp)}`);
    }
  }
});
