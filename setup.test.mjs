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
    bridge: { name: 'Homebridge A1B2', username: '0E:AA:BB:CC:00:01', port: 51826, pin: '031-45-154' },
    platforms: [
      { name: 'Config', port: 8581, platform: 'config' },
      {
        name: 'TELUS Security',
        platform: 'Alarmdotcom',
        username: 'keep-user',
        password: 'keep-password',
        mfaCookie: 'keep-mfa',
        _bridge: { username: '0E:AA:BB:CC:00:02', port: 53101, name: 'TELUS Security Bridge' }
      }
    ]
  };

  const merged1 = mergeSmartHomePlatforms(baseCfg, {
    discoveredSonyTvs: [
      { name: 'Living Room TV', ip: '192.168.10.20', mac: 'aa-bb-cc-11-22-33', modelName: 'Bravia 4K TV' }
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

  const peloton1 = merged1.platforms.find(p => p.platform === 'PelotonBikePlatform');
  assert.equal(peloton1._bridge.name, 'Peloton Smart Bike Bridge');
  assert.equal(peloton1.pairingPort, 48003);
  assert.equal(peloton1.cooldownMinutes, 2);

  const comp1 = merged1.platforms.find(p => p.platform === 'ComputerControlPlatform');
  assert.equal(comp1._bridge.name, 'Computers Bridge');
  assert.equal(comp1.pairingPort, 48004);
  assert.equal(comp1.offAction, 'lock');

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
    bridge: { name: 'Homebridge A1B2', username: '0E:AA:BB:CC:00:01', port: 51826, pin: '031-45-154' },
    platforms: [
      {
        name: 'TELUS Security',
        platform: 'Alarmdotcom',
        username: 'keep-user',
        password: 'keep-password',
        mfaCookie: 'keep-mfa',
        _bridge: { username: '0E:AA:BB:CC:00:02', port: 53101, name: 'TELUS Security Bridge' }
      },
      {
        name: 'Sony Bravia TV',
        platform: 'BraviaPlatform',
        autoscan: true,
        tvs: [
          { name: 'Primary TV', ip: '192.168.10.20', serverPort: 8999, externalaccessory: true, soundoutput: 'speaker' },
          { name: 'Secondary TV', ip: '192.168.10.21', serverPort: 8998, externalaccessory: true, soundoutput: 'speaker' }
        ],
        _bridge: { username: '0E:AA:BB:CC:00:03', port: 53102, name: 'Sony Bravia TV Bridge' }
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

test('Encrypted Bidirectional LAN Sync syncs Dyson, Whirlpool vault, Sony Functions & new devices while enforcing X25519+AES-256-GCM & RCE/CSRF guards', async () => {
  const {
    LanSyncNode,
    formatSyncToken,
    parseSyncToken,
    isAllowedSyncRelativePath
  } = require('./lan-sync.cjs');
  const { EncryptedVault } = require('./plugins/homebridge-whirlpool-laundry/lib/whirlpool-client.js');

  // 1. Strict path whitelist & RCE extension blocklist
  assert.equal(isAllowedSyncRelativePath('config.json'), true);
  assert.equal(isAllowedSyncRelativePath('.uix-dashboard.json'), true);
  assert.equal(isAllowedSyncRelativePath('persist/AccessoryInfo.0EAABBCCDDEE.json'), true);
  assert.equal(isAllowedSyncRelativePath('persist/IdentifierCache.0EAABBCCDDEE.json'), true);
  assert.equal(isAllowedSyncRelativePath('accessories/cachedAccessories.0EAABBCCDDEE'), true);
  assert.equal(isAllowedSyncRelativePath('plugin-persist/homebridge-whirlpool-laundry/session.enc.json'), true);
  assert.equal(isAllowedSyncRelativePath('plugin-persist/homebridge-bravia/sonycookie_Living Room TV'), true);
  for (const forbiddenPath of [
    '../config.json',
    'persist/../../etc/passwd',
    'C:\\Windows\\System32\\cmd.exe',
    '/etc/passwd',
    'windows-standby-valve.cjs',
    'lan-sync-key.json',
    'auth.json',
    '.uix-secrets',
    'plugin-persist/evil/payload.js',
    'plugin-persist/evil/payload.cjs',
    'plugin-persist/evil/payload.ps1',
    'plugin-persist/evil/payload.sh',
    'plugin-persist/evil/payload.command',
    'plugin-persist/evil/payload.exe',
    'plugin-persist/evil/.hidden'
  ]) {
    assert.equal(isAllowedSyncRelativePath(forbiddenPath), false, `Expected ${forbiddenPath} to be blocked`);
  }

  // Token checksum validation
  const rawKey = crypto.randomBytes(32);
  const validTok = formatSyncToken(rawKey);
  assert.deepEqual(parseSyncToken(validTok), rawKey);
  assert.throws(() => parseSyncToken(validTok.slice(0, -2) + 'AA'), /checksum|format|length/i);

  const macDir = await mkdtemp(path.join(os.tmpdir(), 'hb-mac-sync-'));
  const winDir = await mkdtemp(path.join(os.tmpdir(), 'hb-win-sync-'));
  let macNode = null;
  let winNode = null;

  try {
    // Seed MacBook storage: has Dyson paired + Sony TV with Functions & Mute ON + paired Apple Home AccessoryInfo
    await writeFile(path.join(macDir, 'config.json'), JSON.stringify({
      bridge: { name: 'Homebridge TEST', username: '0E:AA:BB:CC:DD:01', port: 51826, pin: '111-22-333', advertiser: 'ciao', bind: ['en0'] },
      accessories: [],
      platforms: [
        { name: 'Config', port: 8581, platform: 'config', host: '127.0.0.1', auth: 'form' },
        {
          name: 'TELUS Security',
          platform: 'Alarmdotcom',
          username: 'owner-login',
          password: 'owner-password',
          mfaCookie: 'mfa-token-xyz',
          _bridge: { username: '0E:AA:BB:CC:DD:02', port: 53101, name: 'TELUS Security Bridge' }
        },
        {
          name: 'Sony Bravia TV',
          platform: 'BraviaPlatform',
          autoscan: true,
          tvs: [{
            name: 'Living TV',
            ip: '192.168.10.20',
            mac: 'AA:BB:CC:11:22:33',
            serverPort: 8999,
            externalaccessory: true,
            functionsAccessory: true,
            muteSwitch: true
          }],
          _bridge: { username: '0E:AA:BB:CC:DD:03', port: 53102, name: 'Sony Bravia TV Bridge' }
        },
        {
          name: 'Dyson',
          platform: 'DysonPureCoolPlatform',
          devices: [{
            serialNumber: 'DYSON-TEST-001',
            ipAddress: '192.168.10.88',
            credentials: Buffer.from(JSON.stringify({ serialNumber: 'DYSON-TEST-001', Name: 'Purifier' })).toString('base64')
          }],
          credentialsGeneratorPort: 48000,
          _bridge: { username: '0E:AA:BB:CC:DD:04', port: 55412, name: 'Dyson Smart Home Bridge' }
        },
        {
          name: 'Whirlpool Laundry',
          platform: 'WhirlpoolLaundryPlatform',
          brand: 'whirlpool',
          region: 'US',
          pairingPort: 48001,
          _bridge: { username: '0E:AA:BB:CC:DD:05', port: 55841, name: 'Whirlpool Laundry Bridge' }
        }
      ]
    }, null, 2));

    const macPersist = path.join(macDir, 'persist');
    const macBraviaPersist = path.join(macDir, 'plugin-persist', 'homebridge-bravia');
    await writeFile(path.join(macDir, '.uix-dashboard.json'), JSON.stringify({ rooms: ['Laundry', 'Living Room'] }));
    await import('node:fs').then(({ mkdirSync }) => {
      mkdirSync(macPersist, { recursive: true });
      mkdirSync(macBraviaPersist, { recursive: true });
    });
    await writeFile(path.join(macPersist, 'AccessoryInfo.0EAABBCCDD04.json'), JSON.stringify({
      displayName: 'Dyson Smart Home Bridge',
      configVersion: 5,
      pairedClients: { 'IOS-UUID-1': 'pubkeyhex' }
    }));
    await writeFile(path.join(macBraviaPersist, 'sonycookie_Living TV'), 'auth=sony-session-cookie');

    // Seed Windows storage (newer mtime!): empty Dyson devices:[], no Sony functions yet, but HAS Whirlpool Washer/Dryer vault paired!
    await new Promise(r => setTimeout(r, 25));
    await writeFile(path.join(winDir, 'config.json'), JSON.stringify({
      bridge: { name: 'Homebridge TEST', username: '0E:AA:BB:CC:DD:01', port: 51826, pin: '111-22-333', advertiser: 'ciao', bind: ['0.0.0.0', 'Wi-Fi'] },
      accessories: [],
      platforms: [
        { name: 'Config', port: 8581, platform: 'config', host: '127.0.0.1', auth: 'form' },
        {
          name: 'Sony Bravia TV',
          platform: 'BraviaPlatform',
          autoscan: true,
          tvs: [{
            name: 'Living TV',
            ip: '192.168.10.20',
            mac: 'AA:BB:CC:11:22:33',
            serverPort: 8999,
            externalaccessory: true
          }],
          _bridge: { username: '0E:AA:BB:CC:DD:03', port: 53102, name: 'Sony Bravia TV Bridge' }
        },
        {
          name: 'Dyson',
          platform: 'DysonPureCoolPlatform',
          devices: [],
          credentialsGeneratorPort: 48000,
          _bridge: { username: '0E:AA:BB:CC:DD:04', port: 55412, name: 'Dyson Smart Home Bridge' }
        },
        {
          name: 'Whirlpool Laundry',
          platform: 'WhirlpoolLaundryPlatform',
          brand: 'whirlpool',
          region: 'US',
          pairingPort: 48001,
          _bridge: { username: '0E:AA:BB:CC:DD:99', port: 55999, name: 'Whirlpool Laundry Bridge' }
        }
      ]
    }, null, 2));

    const winPersist = path.join(winDir, 'persist');
    await import('node:fs').then(({ mkdirSync }) => mkdirSync(winPersist, { recursive: true }));
    // Unpaired placeholder on Windows must NOT overwrite MacBook's paired AccessoryInfo!
    await writeFile(path.join(winPersist, 'AccessoryInfo.0EAABBCCDD04.json'), JSON.stringify({
      displayName: 'Dyson Smart Home Bridge',
      configVersion: 1,
      pairedClients: {}
    }));
    const winWpVault = new EncryptedVault(path.join(winDir, 'plugin-persist', 'homebridge-whirlpool-laundry'));
    winWpVault.save({ email: 'laundry@example.com', password: 'washer-dryer-secret', refreshToken: 'wp-rt-1' });

    macNode = new LanSyncNode({
      storageDir: macDir,
      role: 'macbook',
      syncPort: 0,
      portalPort: 0,
      allowLoopbackPeers: true,
      enableWatcher: false,
      enableDiscovery: false,
      networkInterfacesFn: () => ({ en0: [{ family: 'IPv4', address: '192.168.10.10', netmask: '255.255.255.0', internal: false }] })
    });
    winNode = new LanSyncNode({
      storageDir: winDir,
      role: 'windows',
      syncPort: 0,
      portalPort: 0,
      allowLoopbackPeers: true,
      enableWatcher: false,
      enableDiscovery: false,
      networkInterfacesFn: () => ({ 'Wi-Fi': [{ family: 'IPv4', address: '192.168.10.11', netmask: '255.255.255.0', internal: false }] })
    });

    await macNode.start();
    await winNode.start();

    // Before pairing keys match, sync must fail with 401 key mismatch
    const mismatchRes = await winNode.syncWithPeer({ candidateIp: '127.0.0.1', targetPort: macNode.syncPort });
    assert.equal(mismatchRes.ok, false);
    assert.match(String(mismatchRes.error), /mismatch/i);

    // Localhost portal CSRF & Host guard check
    const badPortalOrigin = await fetch(`http://localhost:${winNode.portalPort}/api/sync-now`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{}'
    });
    assert.equal(badPortalOrigin.status, 403);

    // Pair Windows with MacBook's HBSYNC1 token and run bidirectional sync!
    winNode.setPairingToken(macNode.getPairingToken());
    const sync1 = await winNode.syncWithPeer({ candidateIp: '127.0.0.1', targetPort: macNode.syncPort });
    assert.equal(sync1.ok, true);

    // Verify Windows received Dyson, Sony Functions/Mute, Sony cookie, TELUS, and paired Dyson AccessoryInfo while keeping Windows bind!
    const winCfg1 = JSON.parse(await readFile(path.join(winDir, 'config.json'), 'utf8'));
    assert.deepEqual(winCfg1.bridge.bind, ['0.0.0.0', 'Wi-Fi']);
    const winDyson = winCfg1.platforms.find(p => p.platform === 'DysonPureCoolPlatform');
    assert.equal(winDyson.devices.length, 1);
    assert.equal(winDyson.devices[0].serialNumber, 'DYSON-TEST-001');
    const winBravia = winCfg1.platforms.find(p => p.platform === 'BraviaPlatform');
    assert.equal(winBravia.tvs[0].functionsAccessory, true);
    assert.equal(winBravia.tvs[0].muteSwitch, true);
    const winPairedDyson = JSON.parse(await readFile(path.join(winPersist, 'AccessoryInfo.0EAABBCCDD04.json'), 'utf8'));
    assert.equal(Object.keys(winPairedDyson.pairedClients).length, 1);
    const winSonyCookie = await readFile(path.join(winDir, 'plugin-persist', 'homebridge-bravia', 'sonycookie_Living TV'), 'utf8');
    assert.equal(winSonyCookie, 'auth=sony-session-cookie');

    // Verify MacBook received Windows's Whirlpool encrypted vault (decryptable!) while keeping MacBook bind ['en0']!
    const macCfg1 = JSON.parse(await readFile(path.join(macDir, 'config.json'), 'utf8'));
    assert.deepEqual(macCfg1.bridge.bind, ['en0']);
    const macWpVault = new EncryptedVault(path.join(macDir, 'plugin-persist', 'homebridge-whirlpool-laundry'));
    const macWpCreds = macWpVault.load();
    assert.equal(macWpCreds.email, 'laundry@example.com');
    assert.equal(macWpCreds.password, 'washer-dryer-secret');

    // Round 2: Add a brand-new plugin/device on Windows -> syncs automatically to MacBook!
    winCfg1.platforms.push({
      name: 'Garage Smart Plug',
      platform: 'GoveeHomebridgePlugin',
      _bridge: { username: '0E:AA:BB:CC:DD:77', port: 57111, name: 'Govee Bridge' }
    });
    await writeFile(path.join(winDir, 'config.json'), JSON.stringify(winCfg1, null, 2));
    const sync2 = await winNode.syncWithPeer({ candidateIp: '127.0.0.1', targetPort: macNode.syncPort });
    assert.equal(sync2.ok, true);
    const macCfg2 = JSON.parse(await readFile(path.join(macDir, 'config.json'), 'utf8'));
    assert.ok(macCfg2.platforms.some(p => p.platform === 'GoveeHomebridgePlugin'));
  } finally {
    if (winNode) await winNode.stop();
    if (macNode) await macNode.stop();
    await rm(macDir, { recursive: true, force: true });
    await rm(winDir, { recursive: true, force: true });
  }
});

test('Peloton Smart Bike plugin authenticates Auth0 PKCE, refreshes tokens, parses live rides, and enforces localhost security', async () => {
  const {
    EncryptedVault,
    PelotonClient,
    parsePelotonWorkouts
  } = require('./plugins/homebridge-peloton-bike/lib/peloton-client.js');
  const {
    isLoopbackAddress,
    isLoopbackHostHeader,
    isAllowedOrigin
  } = require('./plugins/homebridge-peloton-bike/index.js');

  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.55'), false);
  assert.equal(isLoopbackHostHeader('localhost:48003', 48003), true);
  assert.equal(isLoopbackHostHeader('attacker.example:48003', 48003), false);
  assert.equal(isAllowedOrigin('http://localhost:48003', 48003), true);
  assert.equal(isAllowedOrigin('https://attacker.example', 48003), false);

  const nowSec = 1_800_000_000;
  const activeRide = parsePelotonWorkouts({
    data: [{
      id: 'wk-live-1',
      status: 'IN_PROGRESS',
      fitness_discipline: 'cycling',
      start_time: nowSec - 600,
      total_work: 185400,
      ride: { title: '30 min Pop Ride', instructor: { name: 'Cody Rigsby' } }
    }]
  }, { cyclingOnly: true, nowSec });
  assert.equal(activeRide.isRunning, true);
  assert.equal(activeRide.title, '30 min Pop Ride');
  assert.equal(activeRide.instructor, 'Cody Rigsby');
  assert.equal(activeRide.totalOutputKj, 185);

  const staleRide = parsePelotonWorkouts({
    data: [{ id: 'wk-stale', status: 'IN_PROGRESS', fitness_discipline: 'cycling', start_time: nowSec - 8 * 3600 }]
  }, { cyclingOnly: true, nowSec });
  assert.equal(staleRide.isRunning, false);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'peloton-vault-test-'));
  try {
    const vault = new EncryptedVault(tmpDir);
    vault.save({ accessToken: 'secret-access-jwt', refreshToken: 'secret-refresh-tok', userId: 'u-123' });
    const cipherText = await readFile(path.join(tmpDir, 'session.enc.json'), 'utf8');
    assert.ok(!cipherText.includes('secret-access-jwt'));
    assert.ok(!cipherText.includes('secret-refresh-tok'));
    assert.equal(vault.load().userId, 'u-123');
    vault.clear();

    const mockFetch = async (urlStr) => {
      if (urlStr.startsWith('https://auth.onepeloton.com/authorize')) {
        return new Response('', {
          status: 302,
          headers: {
            location: 'https://auth.onepeloton.com/login?state=srv-state-1',
            'set-cookie': '_csrf=csrf-tok-1; Path=/; Secure; HttpOnly'
          }
        });
      }
      if (urlStr === 'https://auth.onepeloton.com/login?state=srv-state-1') {
        return new Response('<html>login</html>', { status: 200 });
      }
      if (urlStr === 'https://auth.onepeloton.com/usernamepassword/login') {
        return new Response(
          '<form method="POST" action="https://auth.onepeloton.com/login/callback"><input type="hidden" name="wa" value="wsignin1.0"/><input type="hidden" name="wctx" value="ctx-1"/></form>',
          { status: 200 }
        );
      }
      if (urlStr === 'https://auth.onepeloton.com/login/callback') {
        return new Response('', {
          status: 302,
          headers: { location: 'https://members.onepeloton.com/callback?code=auth-code-xyz' }
        });
      }
      if (urlStr === 'https://auth.onepeloton.com/oauth/token') {
        return new Response(JSON.stringify({
          access_token: 'pkce-access-123',
          refresh_token: 'pkce-refresh-456',
          expires_in: 172800
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr === 'https://api.onepeloton.com/api/me') {
        return new Response(JSON.stringify({
          id: 'rider-001',
          username: 'TestPelotonRider',
          total_workouts: 142
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/api/user/rider-001/workouts')) {
        return new Response(JSON.stringify({
          data: [{
            id: 'wk-99',
            status: 'IN_PROGRESS',
            fitness_discipline: 'cycling',
            start_time: Math.floor(Date.now() / 1000) - 120,
            total_work: 92000,
            ride: { title: '20 min Climb Ride', instructor: { name: 'Emma Lovewell' } }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const client = new PelotonClient({ persistDir: tmpDir, fetchFn: mockFetch });
    const res = await client.loginWithPassword('rider@example.com', 'example-pass');
    assert.equal(res.profile.username, 'TestPelotonRider');
    assert.equal(res.state.isRunning, true);
    assert.equal(res.state.title, '20 min Climb Ride');
    assert.equal(client.hasCredentials(), true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('TELUS native Janus WebRTC & snapshot CameraStreamingDelegate builds loopback SDP, handles ADC-V722W proxy/multi-PT offers, and prepares SRTP sessions', async () => {
  const {
    AdcCameraStreamingDelegate,
    buildLocalRtpSdpFromOffer,
    extractNegotiatedH264Pt,
    parseIceServersConfig,
    parseLiveVideoSourceAttributes
  } = require('./plugins/telus-camera-stream/adc-camera-streamer.cjs');

  const parsedSource = parseLiveVideoSourceAttributes({
    data: {
      attributes: {
        janusGatewayUrl: 'wss://adcwebrtcproxy.example.com/janus',
        janusToken: 'tok,alarm.com,janus.plugin.streaming:sig',
        iceServers: JSON.stringify([{ urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }]),
        janusStreamId: '42'
      }
    }
  });
  assert.equal(parsedSource.isJanus, true);
  assert.equal(parsedSource.streamId, 42);
  assert.equal(parsedSource.iceServers[0].username, 'u');
  assert.deepEqual(parseIceServersConfig('not-json'), [{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.deepEqual(parseIceServersConfig([['turn:turn2.example.com:3478', 'tu', 'tp']]), [
    { urls: 'turn:turn2.example.com:3478', username: 'tu', credential: 'tp' }
  ]);

  // Older ADC-V722W returning wss:// betaPlayerProxyUrl/proxyUrl must NOT put wss:// into directUrl (which crashes ffmpeg -i)
  const v722Proxy = parseLiveVideoSourceAttributes({
    data: {
      attributes: {
        betaPlayerProxyUrl: 'wss://video-proxy.example.com/live/stream1',
        streamUsage: 'LiveViewWebRtsp'
      }
    }
  });
  assert.equal(v722Proxy.isJanus, false);
  assert.equal(v722Proxy.wsProxyUrl, 'wss://video-proxy.example.com/live/stream1');
  assert.equal(v722Proxy.directUrl, '');

  // Multi-payload H.264 SDP offer (ADC-V722W cloud relay) must emit only ONE clean H.264 PT without orphan rtpmap/fmtp lines
  const sampleOffer = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 102',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=64001f',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;sprop-parameter-sets=Z0LAH9kA,aMljiA=='
  ].join('\r\n');
  const localSdp = buildLocalRtpSdpFromOffer(sampleOffer, 50123);
  assert.equal(localSdp.payloadType, 102);
  assert.ok(localSdp.sdpText.includes('c=IN IP4 127.0.0.1'));
  assert.ok(localSdp.sdpText.includes('m=video 50123 RTP/AVP 102'));
  assert.ok(localSdp.sdpText.includes('sprop-parameter-sets=Z0LAH9kA,aMljiA=='));
  assert.ok(!localSdp.sdpText.includes('a=rtpmap:96'));
  assert.ok(!localSdp.sdpText.includes('a=fmtp:96'));
  assert.ok(!localSdp.sdpText.includes('opus'));
  assert.equal(extractNegotiatedH264Pt('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n'), 96);

  let createdControllerOpts = null;
  const fakeHap = {
    SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
    H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
    H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
    StreamRequestTypes: { START: 'start', RECONFIGURE: 'reconfigure', STOP: 'stop' },
    CameraController: class FakeCameraController {
      static generateSynchronisationSource() { return 12345678; }
      constructor(opts) { createdControllerOpts = opts; }
      forceStopStreamingSession() {}
    }
  };

  // Verify _queryAlarmComLiveSource prefers ?isJanus=true / liveVideoSources Janus response over non-Janus proxyUrl
  const delegate = new AdcCameraStreamingDelegate({
    accessory: { UUID: 'cam-uuid-1', context: { accID: '100-200', name: 'Outdoor Camera', model: 'ADC-V722W' } },
    ctx: {
      api: { hap: fakeHap },
      log: { info() {}, warn() {}, debug() {} },
      loginSession: async () => ({ cookie: 'adc=1', ajaxKey: 'k' })
    },
    adcApi: {
      getCameraSnapshotUrl: async () => null,
      authenticatedGet: async (url) => {
        if (url.includes('?isJanus=true')) {
          return { data: { attributes: { janusGatewayUrl: 'wss://adcwebrtcproxy.example.com/janus', janusToken: 'tok-v722' } } };
        }
        return { data: { attributes: { proxyUrl: 'wss://legacy-proxy.example.com/v722' } } };
      }
    }
  });

  const bestSource = await delegate._queryAlarmComLiveSource('100-200');
  assert.equal(bestSource.isJanus, true);
  assert.equal(bestSource.janusToken, 'tok-v722');

  delegate.createController();
  assert.ok(createdControllerOpts);
  assert.equal(createdControllerOpts.cameraStreamCount, 2);

  const prepResp = await new Promise((resolve, reject) => {
    delegate.prepareStream({
      sessionID: 'sess-1',
      targetAddress: '127.0.0.1',
      addressVersion: 'ipv4',
      video: {
        port: 52000,
        srtpCryptoSuite: 0,
        srtp_key: crypto.randomBytes(16),
        srtp_salt: crypto.randomBytes(14)
      }
    }, (err, res) => (err ? reject(err) : resolve(res)));
  });
  assert.equal(prepResp.video.ssrc, 12345678);
  assert.ok(prepResp.video.port > 0);
  delegate.handleStreamRequest({ sessionID: 'sess-1', type: 'stop' }, () => {});
});

test('MacBook Pro & Windows PC plugin auto-discovers peers, builds Wake-on-LAN packets, and bundled plugins meet Homebridge Verified schema standards', async () => {
  const {
    ComputerManager,
    buildWakeOnLanPacket
  } = require('./plugins/homebridge-computer-control/lib/computer-manager.js');
  const {
    isLoopbackHostHeader: isCompLoopback,
    isAllowedOrigin: isCompOrigin
  } = require('./plugins/homebridge-computer-control/index.js');

  const wolPkt = buildWakeOnLanPacket('AA:BB:CC:11:22:33');
  assert.equal(wolPkt.length, 102);
  assert.equal(wolPkt.subarray(0, 6).toString('hex'), 'ffffffffffff');
  assert.equal(wolPkt.subarray(6, 12).toString('hex'), 'aabbcc112233');
  assert.equal(isCompLoopback('localhost:48004', 48004), true);
  assert.equal(isCompLoopback('192.168.10.50:48004', 48004), false);
  assert.equal(isCompOrigin('http://localhost:48004', 48004), true);
  assert.equal(isCompOrigin('https://evil.example', 48004), false);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'computer-mgr-test-'));
  try {
    await writeFile(path.join(tmpDir, 'macbook-valve.json'), JSON.stringify({
      lastKnownMacIp: '192.168.10.20',
      lastSeenAt: '2026-12-30T12:00:00Z'
    }));

    let wolSent = null;
    let offCalled = null;
    const mgr = new ComputerManager({
      storageDir: tmpDir,
      persistDir: path.join(tmpDir, 'plugin-persist', 'homebridge-computer-control'),
      platform: 'win32',
      netFn: () => ({
        'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.10.21', netmask: '255.255.255.0', mac: '11:22:33:44:55:66' }]
      }),
      probeFn: async ip => ip === '192.168.10.20' ? false : true,
      arpFn: ip => ip === '192.168.10.20' ? 'AA:BB:CC:DD:EE:FF' : '',
      wolFn: async (mac, bcast) => { wolSent = { mac, bcast }; return true; },
      offActionFn: (action, plat) => { offCalled = { action, plat }; return true; },
      log: { info() {}, warn() {}, debug() {} }
    });

    const list = await mgr.refreshStates();
    const mac = list.find(c => c.id === 'macbook');
    const win = list.find(c => c.id === 'windows');
    assert.equal(mac.ip, '192.168.10.20');
    assert.equal(mac.mac, 'AA:BB:CC:DD:EE:FF');
    assert.equal(mac.online, false);
    assert.equal(win.ip, '192.168.10.21');
    assert.equal(win.mac, '11:22:33:44:55:66');
    assert.equal(win.online, true);

    await mgr.setDesiredPowerState('macbook', true);
    assert.deepEqual(wolSent, { mac: 'AA:BB:CC:DD:EE:FF', bcast: '192.168.10.255' });

    await mgr.setDesiredPowerState('windows', false);
    assert.deepEqual(offCalled, { action: 'lock', plat: 'win32' });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  for (const pluginDir of ['homebridge-whirlpool-laundry', 'homebridge-peloton-bike', 'homebridge-computer-control']) {
    const pkg = JSON.parse(await readFile(path.join(REPO_DIR, 'plugins', pluginDir, 'package.json'), 'utf8'));
    const schema = JSON.parse(await readFile(path.join(REPO_DIR, 'plugins', pluginDir, 'config.schema.json'), 'utf8'));
    assert.ok(pkg.keywords.includes('homebridge-plugin'));
    assert.ok(pkg.displayName && pkg.engines?.homebridge && pkg.engines?.node);
    assert.equal(schema.pluginType, 'platform');
    assert.ok(schema.pluginAlias && schema.schema?.properties?.name);
  }
});

test('Peloton Wireless ADB authenticates RSA-2048 tokens, launches Netflix/Disney+/YouTube, captures screenshots, and exposes Apple Home tiles', async () => {
  const net = await import('node:net');
  const {
    PELOTON_APPS,
    PelotonAdbController,
    PelotonScreenStreamingDelegate,
    buildAdbFrame,
    encodeAndroidRsaPublicKey,
    isValidLanHost,
    parseAdbFrames,
    signAdbAuthToken
  } = require('./plugins/homebridge-peloton-bike/lib/peloton-adb.js');

  assert.equal(isValidLanHost('192.168.10.55'), true);
  assert.equal(isValidLanHost('127.0.0.1'), false);
  assert.equal(isValidLanHost('127.0.0.1', true), true);
  assert.deepEqual(PELOTON_APPS.map(a => a.id), ['peloton', 'netflix', 'disney', 'youtube']);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'peloton-adb-test-'));
  const receivedServices = [];
  let acceptedPubKey = '';

  const fakePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(128, 0x42)
  ]);

  const CMD_CNXN = 0x4e584e43;
  const CMD_AUTH = 0x48545541;
  const CMD_OPEN = 0x4e45504f;
  const CMD_OKAY = 0x59414b4f;
  const CMD_CLSE = 0x45534c43;
  const CMD_WRTE = 0x45545257;

  // Mock Peloton Android ADB daemon (adbd) on 127.0.0.1:0
  const mockAdbd = net.createServer(sock => {
    let buf = Buffer.alloc(0);
    const token = crypto.randomBytes(20);
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = parseAdbFrames(buf);
      buf = parsed.remaining;
      for (const f of parsed.frames) {
        if (f.command === CMD_CNXN) {
          sock.write(buildAdbFrame(CMD_AUTH, 1, 0, token));
        } else if (f.command === CMD_AUTH && f.arg0 === 2) {
          if (acceptedPubKey) {
            sock.write(buildAdbFrame(CMD_CNXN, 0x01000001, 262144, Buffer.from('device::ro.product.model=PLTN-RB1VO\0')));
          } else {
            // Simulate first-time connection before user taps Allow -> request RSAPUBLICKEY (arg0=3)
            sock.write(buildAdbFrame(CMD_AUTH, 1, 0, token));
          }
        } else if (f.command === CMD_AUTH && f.arg0 === 3) {
          acceptedPubKey = f.data.toString('utf8').replace(/\0+$/, '');
          sock.write(buildAdbFrame(CMD_CNXN, 0x01000001, 262144, Buffer.from('device::ro.product.model=PLTN-RB1VO\0')));
        } else if (f.command === CMD_OPEN) {
          const localId = f.arg0;
          const svc = f.data.toString('utf8').replace(/\0+$/, '');
          receivedServices.push(svc);
          sock.write(buildAdbFrame(CMD_OKAY, 42, localId));
          let payload = Buffer.from('ok\n');
          if (svc.startsWith('shell:dumpsys power')) {
            payload = Buffer.from([
              'mWakefulness=Awake',
              'mCurrentFocus=Window{123 u0 com.disney.disneyplus/com.bamtechmedia.dominguez.main.MainActivity}',
              'package:com.onepeloton.callisto',
              'package:com.netflix.mediaclient',
              'package:com.disney.disneyplus',
              'package:com.google.android.youtube'
            ].join('\n'));
          } else if (svc === 'exec:screencap -p') {
            payload = fakePng;
          }
          sock.write(buildAdbFrame(CMD_WRTE, 42, localId, payload));
        } else if (f.command === CMD_OKAY) {
          sock.write(buildAdbFrame(CMD_CLSE, 42, f.arg0));
        }
      }
    });
  });

  await new Promise(resolve => mockAdbd.listen(0, '127.0.0.1', resolve));
  const mockPort = mockAdbd.address().port;

  try {
    const adb = new PelotonAdbController({
      vault: { persistDir: tmpDir },
      initialHost: '127.0.0.1',
      initialPort: mockPort,
      allowLoopbackForTest: true,
      log: { info() {}, warn() {}, debug() {} }
    });

    const keys = adb.keyStore.getOrCreateKeyPair();
    const b64Struct = encodeAndroidRsaPublicKey(keys.publicKeyPem).split(' ')[0];
    assert.equal(Buffer.from(b64Struct, 'base64').length, 524);
    const sampleTok = crypto.randomBytes(20);
    const sig = signAdbAuthToken(keys.privateKeyPem, sampleTok);
    const recovered = crypto.publicDecrypt(
      { key: keys.publicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
      sig
    );
    assert.deepEqual(recovered.subarray(-20), sampleTok);

    // 1. Refresh screen status (exercises first-time AUTH public key send -> CNXN -> shell)
    const status = await adb.refreshScreenStatus();
    assert.equal(status.online, true);
    assert.equal(status.authorized, true);
    assert.equal(status.screenAwake, true);
    assert.equal(status.activeAppId, 'disney');
    assert.ok(acceptedPubKey.includes('homebridge@peloton'));

    // 2. Launch Netflix, Disney+, YouTube & Peloton Home (exercises cached RSA signature fast-path)
    await adb.launchApp('netflix');
    assert.equal(adb.activeAppId, 'netflix');
    assert.ok(receivedServices.some(s => s.includes('monkey -p com.netflix.mediaclient')));

    await adb.launchApp('disney');
    assert.equal(adb.activeAppId, 'disney');
    assert.ok(receivedServices.some(s => s.includes('monkey -p com.disney.disneyplus')));

    await adb.launchApp('youtube');
    assert.equal(adb.activeAppId, 'youtube');
    assert.ok(receivedServices.some(s => s.includes('monkey -p com.google.android.youtube')));

    await adb.launchApp('peloton');
    assert.equal(adb.activeAppId, 'peloton');
    assert.ok(receivedServices.some(s => s.includes('monkey -p com.onepeloton.callisto')));

    // 3. Capture PNG screenshot via exec:screencap -p
    const png = await adb.captureScreenshotPng();
    assert.deepEqual(png, fakePng);

    // 4. Verify PelotonScreenStreamingDelegate prepareStream
    const fakeHap = {
      SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
      H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
      H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
      StreamRequestTypes: { START: 'start', RECONFIGURE: 'reconfigure', STOP: 'stop' },
      CameraController: class FakeCam {
        static generateSynchronisationSource() { return 87654321; }
        constructor(opts) { this.opts = opts; }
      }
    };
    const screenDelegate = new PelotonScreenStreamingDelegate({
      hap: fakeHap,
      adb,
      log: { info() {}, warn() {}, debug() {} }
    });
    const ctrl = screenDelegate.createController();
    assert.equal(ctrl.opts.cameraStreamCount, 2);
    const prep = await new Promise((resolve, reject) => {
      screenDelegate.prepareStream({
        sessionID: 'pelo-1',
        targetAddress: '127.0.0.1',
        addressVersion: 'ipv4',
        video: { port: 53000, srtp_key: crypto.randomBytes(16), srtp_salt: crypto.randomBytes(14) }
      }, (err, res) => (err ? reject(err) : resolve(res)));
    });
    assert.equal(prep.video.ssrc, 87654321);
    assert.ok(prep.video.port > 0);
    screenDelegate.handleStreamRequest({ sessionID: 'pelo-1', type: 'stop' }, () => {});
  } finally {
    await new Promise(resolve => mockAdbd.close(resolve));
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
    new RegExp('@' + 'gmail\\.com', 'i'),
    new RegExp('jibril' + '[._-]*abdulkadir', 'i'),
    new RegExp('group' + 'infra', 'i'),
    new RegExp('CA-' + 'L8LNG4J3', 'i'),
    new RegExp('0E:DD:' + '06:31:F5:BF', 'i'),
    new RegExp('0E:12:' + '1A:16:F9:AB', 'i'),
    new RegExp('384-' + '47-632'),
    new RegExp('44:E4:' + 'EE:', 'i'),
    new RegExp('192\\.168\\.1\\.' + '(?:69|242)\\b'),
    new RegExp('XBR-' + '75X800H', 'i'),
    new RegExp('twoFactorAuthenticationId' + '=', 'i')
  ];

  const files = await collectFiles(REPO_DIR);
  for (const fp of files) {
    const text = await readFile(fp, 'utf8');
    for (const rx of forbidden) {
      assert.equal(rx.test(text), false, `Found non-generic pattern ${rx} in ${path.relative(REPO_DIR, fp)}`);
    }
  }
});
