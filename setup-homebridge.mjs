import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ALARMDOTCOM_PLUGIN,
  ALLOW_SCRIPTS_ARG,
  FIREWALL_RULE_NAME,
  listAdapters,
  parseCliArgs,
  QOLSYS_PLUGIN,
  resolveHomeDir,
  selectAdapter,
  validateNodeVersion,
  writeUpdatedBridgeConfig
} from './setup-lib.mjs';

function isWindowsAdmin() {
  try {
    execFileSync('net.exe', ['session'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function runCommand(platform, binary, args, { sudo = false, env = process.env, inherit = true } = {}) {
  const stdio = inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'];
  if (platform === 'win32') {
    return execFileSync('cmd.exe', ['/d', '/c', binary, ...args], {
      encoding: 'utf8',
      env,
      windowsHide: true,
      stdio
    });
  }
  if (sudo && process.getuid?.() !== 0) {
    return execFileSync('sudo', [binary, ...args], { encoding: 'utf8', env, stdio });
  }
  return execFileSync(binary, args, { encoding: 'utf8', env, stdio });
}

function isServiceInstalled(platform) {
  if (platform === 'win32') {
    try {
      execFileSync('sc.exe', ['query', 'Homebridge'], { stdio: 'ignore', windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }
  return existsSync('/Library/LaunchDaemons/com.homebridge.server.plist');
}

function ensureWindowsFirewallRule() {
  const lanCidrs = '192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,fe80::/10,localsubnet';
  try {
    execFileSync('netsh.exe', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE_NAME}`], {
      stdio: 'ignore',
      windowsHide: true
    });
  } catch {}
  try {
    execFileSync('netsh.exe', ['advfirewall', 'firewall', 'show', 'rule', 'name=Homebridge HomeKit (Local Wi-Fi)'], {
      stdio: 'ignore',
      windowsHide: true
    });
    console.log('Windows Firewall HomeKit-only rules are already present.');
  } catch {
    console.log('Adding local-subnet Windows Firewall rules for HomeKit HAP (51000-59999) and mDNS (5353) only...');
    execFileSync('netsh.exe', [
      'advfirewall', 'firewall', 'add', 'rule',
      'name=Homebridge mDNS (UDP 5353)',
      'dir=in', 'action=allow', 'protocol=UDP', 'localport=5353',
      `remoteip=${lanCidrs}`, 'profile=domain,private', 'enable=yes'
    ], { stdio: 'inherit', windowsHide: true });
    execFileSync('netsh.exe', [
      'advfirewall', 'firewall', 'add', 'rule',
      'name=Homebridge HomeKit (Local Wi-Fi)',
      'dir=in', 'action=allow', 'protocol=TCP', 'localport=51000-59999',
      `remoteip=${lanCidrs}`, 'profile=domain,private', 'enable=yes'
    ], { stdio: 'inherit', windowsHide: true });
  }
}

async function waitForFile(filePath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await delay(500);
  }
  return existsSync(filePath);
}

async function main() {
  const platform = process.platform;
  if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('This native setup targets Windows and macOS. On a NAS or Linux server, run: docker compose up -d (see README.md).');
  }

  const { major, isLts } = validateNodeVersion(process.versions.node);
  const cli = parseCliArgs(process.argv.slice(2));
  const homeDir = resolveHomeDir(platform, os.homedir(), process.env);
  const storagePath = path.join(homeDir, '.homebridge');
  const configPath = path.join(storagePath, 'config.json');
  const adapters = listAdapters(os.networkInterfaces());
  if (!adapters.length) {
    throw new Error('No active home Wi-Fi or Ethernet IPv4 interfaces were found. Connect to your home network first.');
  }

  console.log(`Node.js v${process.versions.node} on ${platform === 'win32' ? 'Windows' : 'macOS'}`);
  if (!isLts) {
    console.log(`Note: Node.js ${major} is a non-LTS release. Node.js 22 LTS or 24 LTS is recommended if any plugin reports an engine warning.`);
  }

  if (cli.checkOnly) {
    console.log(`Homebridge storage directory: ${storagePath}`);
    console.log(`Service already installed: ${isServiceInstalled(platform) ? 'yes' : 'no'}`);
    if (platform === 'win32') {
      console.log(`Running as Administrator: ${isWindowsAdmin() ? 'yes' : 'no (required for npm run setup)'}`);
    }
    console.log('Detected candidate network interfaces:');
    adapters.forEach((item, i) => {
      const note = item.likelyVirtual ? ' [likely VirtualBox/virtual - skip unless intended]' : '';
      console.log(`  ${i + 1}. ${item.name} (${item.address})${note}`);
    });
    return;
  }

  if (platform === 'win32' && !isWindowsAdmin()) {
    throw new Error('Open Command Prompt as Administrator, then rerun: npm run setup');
  }

  let adapter;
  if (cli.adapter !== null) {
    adapter = selectAdapter(adapters, cli.adapter);
    console.log(`Selected adapter: ${adapter}`);
  } else if (adapters.length === 1 && !adapters[0].likelyVirtual) {
    adapter = adapters[0].name;
    console.log(`Selected active home network adapter: ${adapter} (${adapters[0].address})`);
  } else {
    if (!process.stdin.isTTY) {
      throw new Error('Run setup from an interactive terminal, or pass --adapter <number|name>.');
    }
    console.log('Choose the physical Wi-Fi or Ethernet adapter connected to the same home network as Qolsys:');
    adapters.forEach((item, i) => {
      const note = item.likelyVirtual ? ' [likely virtual]' : '';
      console.log(`  ${i + 1}. ${item.name} (${item.address})${note}`);
    });
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      adapter = selectAdapter(adapters, await prompt.question('Adapter number (Ctrl+C to cancel): '));
    } finally {
      prompt.close();
    }
  }

  console.log('\nInstalling Homebridge and Homebridge UI globally...');
  runCommand(platform, 'npm', ['install', '-g', ALLOW_SCRIPTS_ARG, 'homebridge', 'homebridge-config-ui-x'], { sudo: true });

  const prefix = runCommand(platform, 'npm', ['prefix', '-g'], { inherit: false }).trim();
  const globalBin = platform === 'win32' ? prefix : path.join(prefix, 'bin');
  const env = { ...process.env, PATH: `${globalBin}${path.delimiter}${process.env.PATH ?? ''}` };

  if (isServiceInstalled(platform)) {
    console.log('Homebridge background service is already installed; keeping existing service registration.');
  } else {
    console.log(`Registering Homebridge background service (storage: ${storagePath})...`);
    runCommand(platform, 'hb-service', ['install', '-U', storagePath], { sudo: true, env });
  }

  if (platform === 'win32') {
    ensureWindowsFirewallRule();
  }

  console.log(`\nInstalling ${ALARMDOTCOM_PLUGIN} (https://www.npmjs.com/package/homebridge-node-alarm-dot-com)...`);
  runCommand(platform, 'npm', ['install', '-g', ALARMDOTCOM_PLUGIN], { sudo: true, env });

  console.log(`\nInstalling ${QOLSYS_PLUGIN} (https://www.npmjs.com/package/homebridge-qolsys)...`);
  runCommand(platform, 'npm', ['install', '-g', '--ignore-scripts', QOLSYS_PLUGIN], { sudo: true, env });

  if (await waitForFile(configPath)) {
    console.log(`Configuring Homebridge mDNS advertiser (ciao) and binding to "${adapter}"...`);
    await writeUpdatedBridgeConfig(configPath, adapter);
    runCommand(platform, 'hb-service', ['restart', '-U', storagePath], { sudo: platform === 'darwin', env });
  } else {
    console.warn(`Could not find ${configPath} yet. In Homebridge UI > Settings > Network, set mDNS Advertiser to Ciao and select "${adapter}".`);
  }

  console.log('\nHomebridge and homebridge-qolsys are installed and running natively (no VM).');
  console.log('Open: http://localhost:8581');
  console.log('Create your local Homebridge admin account, then follow pair-qolsys.md to pair your Qolsys panel and Apple Home.');
  console.log(`Runtime files stay outside this repository: ${storagePath}`);
}

main().catch(error => {
  const detail = error.cause?.message ? ` (${error.cause.message})` : '';
  console.error(`\nSetup stopped: ${error.message}${detail}`);
  if (error.stderr) console.error(String(error.stderr).trim());
  process.exitCode = 1;
});
