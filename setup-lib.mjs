import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export const VM_NAME = 'HomeAssistant-TELUS';
const RELEASES_API = 'https://api.github.com/repos/home-assistant/operating-system/releases';

export function validateAsset(asset) {
  if (!/^haos_ova-\d+(?:\.\d+)+\.vdi\.zip$/.test(asset?.name ?? '')) {
    throw new Error('Expected an official x86-64 VirtualBox Home Assistant image.');
  }
  const url = new URL(asset.browser_download_url);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' ||
      !url.pathname.startsWith('/home-assistant/operating-system/releases/download/') ||
      decodeURIComponent(url.pathname.split('/').at(-1)) !== asset.name) {
    throw new Error('The image URL is not an official Home Assistant release asset.');
  }
  if (!/^sha256:[a-f0-9]{64}$/i.test(asset.digest ?? '')) {
    throw new Error('GitHub did not supply a SHA-256 digest. Stopping before downloading.');
  }
  return asset;
}

export async function findImage(fetchJson) {
  // Some stable releases update only specific boards and have no VM images.
  for (let page = 1; page <= 3; page++) {
    const releases = await fetchJson(`${RELEASES_API}?per_page=20&page=${page}`);
    if (!Array.isArray(releases)) throw new Error('GitHub returned an unexpected release list.');
    for (const release of releases) {
      if (release.draft || release.prerelease) continue;
      const asset = release.assets?.find(a => /^haos_ova-\d+(?:\.\d+)+\.vdi\.zip$/.test(a.name));
      if (asset) return { release: release.tag_name, asset: validateAsset(asset) };
    }
    if (releases.length < 20) break;
  }
  throw new Error('No stable x86-64 VirtualBox image was found in the recent official releases.');
}

export async function verifyFile(filename, digest) {
  if (!/^sha256:[a-f0-9]{64}$/i.test(digest ?? '')) throw new Error('Invalid SHA-256 digest.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  if (hash.digest('hex') !== digest.slice(7).toLowerCase()) {
    throw new Error('The image checksum does not match. This image will not be used.');
  }
}

export function parseAdapters(output) {
  return output.split(/\r?\n\s*\r?\n/).flatMap(block => {
    const name = block.match(/^Name:\s*(.+)$/m)?.[1].trim();
    const status = block.match(/^Status:\s*(.+)$/m)?.[1].trim();
    return name && /^up$/i.test(status ?? '') ? [{ name, status }] : [];
  });
}

export function selectAdapter(adapters, answer) {
  const trimmed = answer.trim();
  if (!trimmed) throw new Error('Enter the number of your home network adapter.');
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (!Number.isSafeInteger(index) || !adapters[index]) throw new Error('That adapter number is not in the list.');
    return adapters[index].name;
  }
  const byName = adapters.find(adapter => adapter.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) return byName.name;
  throw new Error('Enter the number or exact name of an active home network adapter.');
}

export function parseCliArgs(argv) {
  let adapter = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--adapter') {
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
  return { adapter };
}

export function chooseMemory(totalBytes, freeBytes = totalBytes) {
  if (totalBytes < 8 * 1024 ** 3) return 2048;
  // Avoid failing VM startup when host RAM is currently heavily in use.
  return freeBytes >= 5 * 1024 ** 3 ? 4096 : 2048;
}

export function assertVmAbsent(runVBox, name = VM_NAME) {
  const vms = runVBox(['list', 'vms']);
  if (vms.split(/\r?\n/).some(line => line.startsWith(`"${name}" {`))) {
    throw new Error(`${name} already exists. Open VirtualBox to inspect or start it; setup will not replace it.`);
  }
}

export function createVm(runVBox, { adapter, disk, baseFolder, memory }) {
  assertVmAbsent(runVBox);
  runVBox(['createvm', '--name', VM_NAME, '--ostype', 'Linux_64', '--basefolder', baseFolder, '--register']);
  runVBox(['modifyvm', VM_NAME, '--memory', String(memory), '--cpus', '2',
    '--firmware', 'efi', '--ioapic', 'on', '--rtc-use-utc', 'on',
    '--graphicscontroller', 'vmsvga', '--vram', '16', '--audio-enabled', 'off',
    '--boot1', 'disk', '--boot2', 'none', '--boot3', 'none', '--boot4', 'none',
    '--nic1', 'bridged', '--bridge-adapter1', adapter,
    '--nic-promisc1', 'allow-all', '--cable-connected1', 'on']);
  runVBox(['storagectl', VM_NAME, '--name', 'SATA', '--add', 'sata', '--controller', 'IntelAhci']);
  runVBox(['storageattach', VM_NAME, '--storagectl', 'SATA', '--port', '0', '--device', '0',
    '--type', 'hdd', '--medium', disk]);
  runVBox(['startvm', VM_NAME, '--type', 'gui']);
}
