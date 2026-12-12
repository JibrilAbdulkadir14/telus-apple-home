import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  chooseMemory, createVm, findImage, parseAdapters, parseCliArgs, selectAdapter, validateAsset, verifyFile, VM_NAME
} from './setup-lib.mjs';

const asset = {
  name: 'haos_ova-18.4.vdi.zip',
  browser_download_url: 'https://github.com/home-assistant/operating-system/releases/download/18.4/haos_ova-18.4.vdi.zip',
  digest: `sha256:${'a'.repeat(64)}`
};

test('board-only stable releases and prereleases do not hide the latest stable VM image', async () => {
  const result = await findImage(async () => [
    { tag_name: '18.5', assets: [{ name: 'haos_rpi4-64-18.5.img.xz' }] },
    { tag_name: '18.5.rc1', prerelease: true, assets: [asset] },
    { tag_name: '18.4', prerelease: false, assets: [asset] }
  ]);
  assert.equal(result.release, '18.4');
  assert.equal(result.asset, asset);
});

test('image search continues onto another page when recent releases have no VM image', async () => {
  const urls = [];
  const result = await findImage(async url => {
    urls.push(url);
    return urls.length === 1
      ? Array.from({ length: 20 }, () => ({ tag_name: 'partial', assets: [] }))
      : [{ tag_name: '18.4', assets: [asset] }];
  });
  assert.equal(urls.length, 2);
  assert.match(urls[1], /page=2$/);
  assert.equal(result.asset, asset);
});

test('downloads must have a digest and come from the exact official release project', () => {
  assert.throws(() => validateAsset({ ...asset, digest: null }), /SHA-256/);
  assert.throws(() => validateAsset({ ...asset, browser_download_url: asset.browser_download_url.replace('github.com', 'github.com.example.org') }), /official/);
  assert.throws(() => validateAsset({ ...asset, browser_download_url: asset.browser_download_url.replace('home-assistant/', 'someone-else/') }), /official/);
});

test('a changed or corrupted archive is rejected before it can become a VM disk', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ha-image-test-'));
  try {
    const filename = path.join(directory, 'archive.zip');
    const original = 'official image bytes';
    const digest = `sha256:${createHash('sha256').update(original).digest('hex')}`;
    await writeFile(filename, original);
    await verifyFile(filename, digest);
    await writeFile(filename, 'changed image bytes');
    await assert.rejects(verifyFile(filename, digest), /checksum/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('network selection keeps adapter names intact and rejects invalid choices', () => {
  const adapters = parseAdapters('Name: Intel(R) Wi-Fi 6\r\nStatus: Up\r\n\r\nName: Disconnected Ethernet\r\nStatus: Down\r\n');
  assert.equal(adapters.length, 1);
  assert.equal(selectAdapter(adapters, '1'), 'Intel(R) Wi-Fi 6');
  assert.equal(selectAdapter(adapters, 'intel(r) wi-fi 6'), 'Intel(R) Wi-Fi 6');
  for (const answer of ['0', '2', '-1', '', '1; command', '1.5', 'Unknown Adapter']) {
    assert.throws(() => selectAdapter(adapters, answer));
  }
});

test('CLI arguments support --adapter and reject unknown flags', () => {
  assert.deepEqual(parseCliArgs([]), { adapter: null });
  assert.deepEqual(parseCliArgs(['--adapter', '1']), { adapter: '1' });
  assert.deepEqual(parseCliArgs(['--adapter=Intel(R) Wi-Fi 6']), { adapter: 'Intel(R) Wi-Fi 6' });
  assert.throws(() => parseCliArgs(['--adapter']), /--adapter/);
  assert.throws(() => parseCliArgs(['--unknown']), /Unknown option/);
});

test('memory sizing drops to 2048 MB when host free RAM is tight', () => {
  const gib = 1024 ** 3;
  assert.equal(chooseMemory(16 * gib, 8 * gib), 4096);
  assert.equal(chooseMemory(16 * gib, 2 * gib), 2048);
  assert.equal(chooseMemory(6 * gib, 5 * gib), 2048);
});

test('an existing Home Assistant VM prevents every mutation', () => {
  const calls = [];
  assert.throws(() => createVm(args => {
    calls.push(args);
    return `"${VM_NAME}" {existing-uuid}\n`;
  }, { adapter: 'Wi-Fi', disk: 'disk.vdi', baseFolder: 'machines', memory: 2048 }), /already exists/);
  assert.deepEqual(calls, [['list', 'vms']]);
});

test('a VM configuration failure prevents later commands and startup', () => {
  const calls = [];
  assert.throws(() => createVm(args => {
    calls.push(args[0]);
    if (args[0] === 'modifyvm') throw new Error('adapter unavailable');
    return '';
  }, { adapter: 'Wi-Fi', disk: 'disk.vdi', baseFolder: 'machines', memory: 2048 }), /adapter unavailable/);
  assert.deepEqual(calls, ['list', 'createvm', 'modifyvm']);
});
