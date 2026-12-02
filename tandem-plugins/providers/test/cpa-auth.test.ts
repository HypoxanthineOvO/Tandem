import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, stat, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CpaAccessError, readCpaAccess } from '../src/cpa-auth.js';

function fixture(access = 'synthetic-cpa-access') {
  return { type: 'claude', access_token: access, refresh_token: 'synthetic-cpa-refresh', disabled: false, expired: new Date(Date.now() + 3600_000).toISOString() };
}

async function directory(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'vsp-cpa-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('reads the configured CPA fields without changing or copying the credential', async t => {
  const root = await directory(t);
  const file = join(root, 'account.json');
  const value = fixture();
  await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const before = await stat(file);
  const result = await readCpaAccess(file);
  assert.deepEqual(result, { token: value.access_token, expires: Date.parse(value.expired), source: 'cpa' });
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), value);
});

test('rereads the selected CPA file after CPA rotates its credential', async t => {
  const root = await directory(t);
  const file = join(root, 'account.json');
  await writeFile(file, JSON.stringify(fixture('synthetic-first')));
  assert.equal((await readCpaAccess(file)).token, 'synthetic-first');
  await writeFile(file, JSON.stringify(fixture('synthetic-second')));
  assert.equal((await readCpaAccess(file)).token, 'synthetic-second');
});

test('rejects both a symlink file and a symlink parent directory', async t => {
  const root = await directory(t);
  const file = join(root, 'account.json');
  await writeFile(file, JSON.stringify(fixture()));
  const link = join(root, 'account-link.json');
  await symlink(file, link);
  await assert.rejects(readCpaAccess(link), error => error instanceof CpaAccessError && error.code === 'cpaNotRegular');
  const parentLink = join(root, 'parent-link');
  await symlink(root, parentLink, 'dir');
  await assert.rejects(readCpaAccess(join(parentLink, 'account.json')), error => error instanceof CpaAccessError && error.code === 'cpaNotRegular');
});

test('rejects nonregular and oversized files', async t => {
  const root = await directory(t);
  await assert.rejects(readCpaAccess(root), error => error instanceof CpaAccessError && error.code === 'cpaNotRegular');
  const file = join(root, 'oversized.json');
  await writeFile(file, Buffer.alloc(70 * 1024, 32));
  await assert.rejects(readCpaAccess(file), error => error instanceof CpaAccessError && error.code === 'cpaTooLarge');
});

test('does not search another account when the selected file is missing or invalid', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'valid.json'), JSON.stringify(fixture()));
  await assert.rejects(readCpaAccess(join(root, 'missing.json')), error => error instanceof CpaAccessError && error.code === 'cpaUnavailable');
  const invalid = join(root, 'invalid.json');
  await writeFile(invalid, JSON.stringify({ type: 'codex', access_token: 'synthetic-other-provider' }));
  await assert.rejects(readCpaAccess(invalid), error => error instanceof CpaAccessError && error.code === 'cpaInvalidCredential');
  await assert.rejects(readCpaAccess('valid.json'), error => error instanceof CpaAccessError && error.code === 'cpaInvalidPath');
});

test('expired or disabled CPA accounts fail without refreshing or writing', async t => {
  const root = await directory(t);
  const file = join(root, 'account.json');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Credential reader must never make a network request'); });
  for (const [value, code] of [[{ ...fixture(), expired: '2000-01-01T00:00:00Z' }, 'cpaExpired'], [{ ...fixture(), disabled: true }, 'cpaDisabled']] as const) {
    const contents = JSON.stringify(value);
    await writeFile(file, contents);
    await assert.rejects(readCpaAccess(file), error => error instanceof CpaAccessError && error.code === code);
    assert.equal(await readFile(file, 'utf8'), contents);
  }
});

test('malformed JSON and token fields cannot expose credential contents in errors', async t => {
  const root = await directory(t);
  const file = join(root, 'account.json');
  for (const contents of ['{"access_token":"private-sentinel', JSON.stringify({ ...fixture(), access_token: 'private-sentinel\r\nX-Injected: yes' }), JSON.stringify({ ...fixture(), expired: 'private-sentinel' })]) {
    await writeFile(file, contents);
    await assert.rejects(readCpaAccess(file), error => {
      assert.ok(error instanceof CpaAccessError);
      assert.equal(error.code, 'cpaInvalidCredential');
      assert.ok(!String(error).includes('private-sentinel'));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});


test('Antigravity login cannot be mistaken for a Claude account', async t => {
  const root = await directory(t); const file = join(root, 'account.json');
  await writeFile(file, JSON.stringify({ type: 'antigravity', access_token: 'synthetic-google', project_id: 'test-project' }));
  assert.equal((await readCpaAccess(file, 'antigravity')).projectId, 'test-project');
  await assert.rejects(readCpaAccess(file), error => error instanceof CpaAccessError && error.code === 'cpaInvalidCredential');
});
