import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ALLOW_SCRIPTS_ARG =
  '--allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor';
export const ALARMDOTCOM_PLUGIN = 'homebridge-node-alarm-dot-com';
export const QOLSYS_PLUGIN = 'homebridge-qolsys';
export const FIREWALL_RULE_NAME = 'Homebridge (Node.js)';

const VIRTUAL_NAME_PREFIX =
  /^(?:loopback|vethernet|virtualbox|vmware|utun|awdl|llw|bridge|docker|br-|veth|tailscale|tun|tap|wg|gif|stf|ap\d)/i;
const VIRTUAL_NAME_SUBSTRING =
  /hyper-v|vpn|anyconnect|cisco|virtualbox|vmware|wsl|teredo|isatap|bluetooth/i;

export function validateNodeVersion(versionString) {
  const major = Number(String(versionString ?? '').split('.')[0]);
  if (!Number.isSafeInteger(major) || major < 20) {
    throw new Error('Node.js 20 or newer is required (Node.js 22 LTS or 24 LTS recommended).');
  }
  return { major, isLts: major === 20 || major === 22 || major === 24 };
}

export function listAdapters(networkInterfaces) {
  const results = [];
  for (const [rawName, entries] of Object.entries(networkInterfaces ?? {})) {
    const name = rawName.trim();
    if (!name || VIRTUAL_NAME_PREFIX.test(name) || VIRTUAL_NAME_SUBSTRING.test(name)) continue;
    const ipv4 = (entries ?? []).find(entry =>
      (entry?.family === 'IPv4' || entry?.family === 4) &&
      !entry.internal &&
      typeof entry.address === 'string' &&
      !entry.address.startsWith('169.254.')
    );
    if (!ipv4) continue;
    // 192.168.56.1 is VirtualBox's default Host-Only adapter IP on Windows ("Ethernet N").
    const likelyVirtual = ipv4.address === '192.168.56.1';
    results.push({ name, address: ipv4.address, likelyVirtual });
  }
  return results.sort((a, b) => Number(a.likelyVirtual) - Number(b.likelyVirtual));
}

export function selectAdapter(adapters, answer) {
  const trimmed = String(answer ?? '').trim();
  if (!trimmed) throw new Error('Enter the number of your home network adapter.');
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (!Number.isSafeInteger(index) || !adapters[index]) {
      throw new Error('That adapter number is not in the list.');
    }
    return adapters[index].name;
  }
  const byName = adapters.find(adapter => adapter.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) return byName.name;
  throw new Error('Enter the number or exact name of an active home network adapter.');
}

export function parseCliArgs(argv) {
  let adapter = null;
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--adapter') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Pass an adapter number or name after --adapter.');
      adapter = value;
    } else if (arg.startsWith('--adapter=')) {
      const value = arg.slice('--adapter='.length);
      if (!value) throw new Error('Pass an adapter number or name after --adapter=.');
      adapter = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { adapter, checkOnly };
}

export function resolveHomeDir(platform, homedir, env = {}) {
  if (platform === 'darwin' && homedir === '/var/root' && /^[a-zA-Z0-9._-]+$/.test(env.SUDO_USER ?? '') && env.SUDO_USER !== 'root') {
    return path.posix.join('/Users', env.SUDO_USER);
  }
  return homedir;
}

export function updateBridgeConfig(rawJson, adapterName) {
  if (!adapterName || typeof adapterName !== 'string') {
    throw new Error('A valid network adapter name is required.');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Existing Homebridge config.json is not valid JSON; refusing to modify it.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Existing Homebridge config.json must contain a JSON object.');
  }
  const bridge = parsed.bridge && typeof parsed.bridge === 'object' && !Array.isArray(parsed.bridge)
    ? parsed.bridge
    : {};
  const updated = {
    ...parsed,
    bridge: {
      ...bridge,
      advertiser: 'ciao',
      bind: [adapterName]
    }
  };
  return `${JSON.stringify(updated, null, 4)}\n`;
}

export async function writeUpdatedBridgeConfig(configPath, adapterName) {
  const current = await readFile(configPath, 'utf8');
  const next = updateBridgeConfig(current, adapterName);
  const partial = `${configPath}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, next, { encoding: 'utf8', flag: 'wx' });
    await rename(partial, configPath);
  } finally {
    await rm(partial, { force: true });
  }
}

export function mergeStartupOptions(existing, { globalModules, useSystemCa = false }) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : {};
  const env = base.env && typeof base.env === 'object' && !Array.isArray(base.env)
    ? { ...base.env }
    : {};
  if (globalModules) {
    env.UIX_CUSTOM_PLUGIN_PATH = globalModules;
    env.NODE_PATH = globalModules;
  }
  if (useSystemCa) {
    env.NODE_USE_SYSTEM_CA = '1';
    env.NODE_OPTIONS = '--use-system-ca';
  }
  return {
    debugMode: Boolean(base.debugMode),
    keepOrphans: Boolean(base.keepOrphans),
    insecureMode: base.insecureMode !== false,
    ...base,
    env
  };
}
