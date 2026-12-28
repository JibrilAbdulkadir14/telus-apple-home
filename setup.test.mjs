import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  configureSonyBraviaButtons,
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
  updateBridgeConfig,
  validateNodeVersion,
  writeUpdatedBridgeConfig
} from './setup-lib.mjs';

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

test('mergeStartupOptions preserves existing flags while adding plugin paths and system CA env', () => {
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
      { name: 'Family room TV', ip: '192.168.1.122', mac: 'aa-bb-cc-11-22-33', modelName: 'XBR-75X800H' }
    ],
    makeMac,
    makePort
  });

  const adc = merged1.platforms.find(p => p.platform === 'Alarmdotcom');
  assert.deepEqual(adc, baseCfg.platforms[1]);

  const bravia1 = merged1.platforms.find(p => p.platform === 'BraviaPlatform');
  assert.equal(bravia1.autoscan, true);
  assert.equal(bravia1._bridge.name, 'Sony Bravia TV Bridge');
  assert.equal(bravia1.tvs.length, 1);
  assert.equal(bravia1.tvs[0].ip, '192.168.1.122');
  assert.equal(bravia1.tvs[0].mac, 'AA:BB:CC:11:22:33');
  assert.equal(bravia1.tvs[0].serverPort, 8999);
  assert.equal(bravia1.tvs[0].externalaccessory, true);

  const dyson1 = merged1.platforms.find(p => p.platform === 'DysonPureCoolPlatform');
  assert.equal(dyson1._bridge.name, 'Dyson Smart Home Bridge');
  assert.equal(dyson1.credentialsGeneratorPort, 48000);
  assert.deepEqual(dyson1.devices, []);

  // Second run when a 2nd Sony TV is powered on merges cleanly with unique serverPort 8998 and keeps Child Bridge IDs.
  const merged2 = mergeSmartHomePlatforms(merged1, {
    discoveredSonyTvs: [
      { name: 'Family room TV', ip: '192.168.1.122', mac: 'aa:bb:cc:11:22:33' },
      { name: 'Bedroom TV', ip: '192.168.1.145', mac: 'aa:bb:cc:44:55:66' }
    ],
    makeMac,
    makePort
  });
  const bravia2 = merged2.platforms.find(p => p.platform === 'BraviaPlatform');
  assert.equal(bravia2._bridge.username, bravia1._bridge.username);
  assert.equal(bravia2.tvs.length, 2);
  assert.equal(bravia2.tvs[1].name, 'Bedroom TV');
  assert.equal(bravia2.tvs[1].serverPort, 8998);
  assert.equal(bravia2.tvs[1].externalaccessory, true);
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
          { name: 'Family room TV', ip: '192.168.1.122', serverPort: 8999, externalaccessory: true, soundoutput: 'speaker' },
          { name: 'Bedroom TV', ip: '192.168.1.165', serverPort: 8998, externalaccessory: true, soundoutput: 'speaker' }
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
});
