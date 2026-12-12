import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tls from 'node:tls';
import {
  assertVmAbsent, chooseMemory, createVm, findImage, parseAdapters, parseCliArgs, selectAdapter, verifyFile, VM_NAME
} from './setup-lib.mjs';

const API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'telus-apple-home-setup'
};

async function fetchJson(url) {
  const response = await fetch(url, { headers: API_HEADERS, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`GitHub release lookup failed (HTTP ${response.status}). Try again later.`);
  return response.json();
}

function findVBox() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Oracle', 'VirtualBox', 'VBoxManage.exe'),
    path.join(process.env.ProgramW6432 || 'C:\\Program Files', 'Oracle', 'VirtualBox', 'VBoxManage.exe')
  ];
  try {
    candidates.push(...execFileSync('where.exe', ['VBoxManage.exe'], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    }).trim().split(/\r?\n/));
  } catch { /* VirtualBox is usually installed outside PATH. */ }
  const result = candidates.find(candidate => candidate && existsSync(candidate));
  if (!result) throw new Error('Install Oracle VirtualBox first, then rerun setup. See README.md.');
  return result;
}

async function downloadImage(asset, destination) {
  if (existsSync(destination)) {
    console.log('Checking the previously downloaded archive...');
    await verifyFile(destination, asset.digest);
    return;
  }
  const partial = `${destination}.${randomUUID()}.partial`;
  try {
    console.log(`Downloading ${asset.name} (${Math.round(asset.size / 1048576)} MB). This may take a few minutes...`);
    const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(1800000) });
    if (!response.ok || !response.body) throw new Error(`Image download failed (HTTP ${response.status}).`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: 'wx' }));
    console.log('Verifying SHA-256...');
    await verifyFile(partial, asset.digest);
    await rename(partial, destination);
  } finally {
    await rm(partial, { force: true });
  }
}

async function main() {
  if (typeof tls.getCACertificates === 'function' && typeof tls.setDefaultCACertificates === 'function') {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  }
  if (process.platform !== 'win32' || process.arch !== 'x64' || /arm|aarch/i.test(os.machine())) {
    throw new Error('This setup targets Intel/AMD 64-bit Windows PCs. See the official guide for other platforms.');
  }
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Node.js 20 or newer is required.');
  if (os.totalmem() < 4 * 1024 ** 3 || os.cpus().length < 2) {
    throw new Error('This setup needs at least 4 GB of host RAM and two logical processors.');
  }

  const cli = parseCliArgs(process.argv.slice(2));
  const vbox = findVBox();
  const runVBox = args => execFileSync(vbox, args, {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const version = runVBox(['--version']).trim();
  if (!/^\d/.test(version) || Number(version.split('.')[0]) < 7) {
    throw new Error('Install VirtualBox 7 or newer, then rerun setup.');
  }
  assertVmAbsent(runVBox);
  const adapters = parseAdapters(runVBox(['list', 'bridgedifs']));
  if (!adapters.length) throw new Error('No active network adapters were found. Connect to your home Wi-Fi or Ethernet first.');

  console.log(`VirtualBox ${version}`);
  let adapter;
  if (cli.adapter !== null) {
    adapter = selectAdapter(adapters, cli.adapter);
    console.log(`Selected adapter: ${adapter}`);
  } else {
    if (!process.stdin.isTTY) {
      throw new Error('Run setup from an interactive Command Prompt, or pass --adapter <number|name>.');
    }
    console.log('Choose the physical Wi-Fi or Ethernet adapter connected to the same home network as Qolsys.');
    console.log('Skip VPN, virtual, guest-network and disconnected adapters.');
    adapters.forEach((item, i) => console.log(`  ${i + 1}. ${item.name}`));
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      adapter = selectAdapter(adapters, await prompt.question('Adapter number (Ctrl+C to cancel): '));
    } finally {
      prompt.close();
    }
  }

  // Keep the VM and its eventual credentials outside the Git checkout.
  const base = path.join(os.homedir(), 'HomeAssistant-TELUS');
  const downloads = path.join(base, 'downloads');
  const machines = path.join(base, 'machines');
  await mkdir(downloads, { recursive: true });
  await mkdir(machines, { recursive: true });
  const { release, asset } = await findImage(fetchJson);
  console.log(`Using official Home Assistant OS ${release}.`);
  const archive = path.join(downloads, asset.name);
  await downloadImage(asset, archive);

  const diskDirectory = await mkdtemp(path.join(base, 'disk-'));
  console.log('Extracting the VM disk...');
  // Paths are passed as environment variables, never interpolated into shell code.
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath $env:HA_TELUS_ARCHIVE -DestinationPath $env:HA_TELUS_DISK_DIR -ErrorAction Stop'], {
    env: { ...process.env, HA_TELUS_ARCHIVE: archive, HA_TELUS_DISK_DIR: diskDirectory },
    windowsHide: true, stdio: 'inherit'
  });
  const disks = (await readdir(diskDirectory)).filter(name => name.toLowerCase().endsWith('.vdi'));
  if (disks.length !== 1) throw new Error('The archive did not contain exactly one VDI disk. Stopping.');
  const memory = chooseMemory(os.totalmem(), os.freemem());
  if (os.totalmem() >= 8 * 1024 ** 3 && memory === 2048) {
    console.log('Host free RAM is currently tight; starting with 2048 MB RAM so VirtualBox can allocate memory reliably.');
  }
  console.log(`Creating ${VM_NAME} with ${memory} MB RAM, 2 CPUs and bridged networking...`);
  try {
    createVm(runVBox, { adapter, disk: path.join(diskDirectory, disks[0]), baseFolder: machines, memory });
  } catch (error) {
    console.error('VM setup did not finish. Inspect HomeAssistant-TELUS in VirtualBox before trying again.');
    console.error('No existing VM is overwritten or automatically deleted.');
    throw error;
  }
  console.log('\nHome Assistant OS has been started. Initial preparation can take several minutes.');
  console.log('Then open: http://homeassistant.local (or http://homeassistant.local:8123 on older releases)');
  console.log('If that name fails, use http://<the IPv4 address shown in the VM console>');
  console.log('Create your local account, then follow pair-qolsys.md in this repository.');
  console.log(`VM files are stored outside this repository: ${base}`);
  console.log('Qolsys and Apple Home have NOT been paired by this script.');
}

main().catch(error => {
  const detail = error.cause?.message ? ` (${error.cause.message})` : '';
  console.error(`\nSetup stopped: ${error.message}${detail}`);
  if (error.stderr) console.error(String(error.stderr).trim());
  process.exitCode = 1;
});
