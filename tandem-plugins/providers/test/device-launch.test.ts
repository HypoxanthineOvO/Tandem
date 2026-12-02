import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishDeviceLaunch } from '../src/device-launch.js';

test('a stale process cannot remove the newer private launch capability', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-device-'));
  try {
    const path = join(dir, 'launch.json');
    const first = await publishDeviceLaunch(path, 'http://127.0.0.1:24081/?token=fixture-first');
    const second = await publishDeviceLaunch(path, 'http://127.0.0.1:24081/?token=fixture-second');
    await first();
    assert.equal(JSON.parse(await readFile(path, 'utf8')).url, 'http://127.0.0.1:24081/?token=fixture-second');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await second(); await assert.rejects(readFile(path));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('launch capabilities cannot target public hosts', async () => {
  await assert.rejects(publishDeviceLaunch('/tmp/unused-launch.json', 'https://example.com/?token=fixture'), /loopback/);
});
