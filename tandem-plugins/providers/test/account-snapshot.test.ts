import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';
import { accountSnapshot, type AccountBinding } from '../src/accounts.js';

test('hot account additions preserve existing quota request bindings and isolate changed credentials', () => {
  const config: AccountBinding[] = [{ id: 'cpa1', provider: 'claude-cpa', label: 'CPA 1', credentialFile: '/fixture/one.json' }];
  const first = accountSnapshot(config);
  const request = first.accounts.find(account => account.id === 'cpa1')!;
  config.push({ id: 'cpa4', provider: 'claude-cpa', label: 'CPA 4', credentialFile: '/fixture/four.json' });
  const added = accountSnapshot(config, first.accounts);
  assert.deepEqual(added.changed, ['cpa4']);
  assert.equal(added.accounts.find(account => account.id === 'cpa1'), request);
  config[0]!.credentialFile = '/fixture/replacement.json';
  const replaced = accountSnapshot(config, added.accounts);
  assert.deepEqual(replaced.changed, ['cpa1']);
  assert.equal(request.binding!.credentialFile, '/fixture/one.json');
  assert.notEqual(replaced.accounts.find(account => account.id === 'cpa1'), request);
  assert.deepEqual(accountSnapshot(config.slice(1), replaced.accounts).changed, ['cpa1']);
});

test('account snapshots reject duplicates without altering previous state and retain isolated defaults', () => {
  const isolated: AccountBinding = { id: 'antigravity', credentialFile: '/fixture/google.json' };
  const first = accountSnapshot([], [], isolated);
  const before = JSON.stringify(first);
  assert.throws(() => accountSnapshot([{ id: 'claude-cpa' }, { id: 'claude-cpa' }], first.accounts, isolated), /duplicate/);
  assert.equal(JSON.stringify(first), before);
  assert.deepEqual(accountSnapshot([], first.accounts, isolated).changed, []);
  assert.equal(first.accounts.find(account => account.id === 'antigravity')!.binding!.credentialFile, isolated.credentialFile);
});

test('multi-provider-gateway example loads cleanly through accountSnapshot using configured cpaPoolProviders', () => {
  const doc = yaml.load(readFileSync(new URL('../../../config.example/multi-provider-gateway.yml', import.meta.url), 'utf8')) as {
    id?: string;
    config?: { accounts?: AccountBinding[]; cpaPoolProviders?: string[] };
  }[];
  const providersEntry = doc.find(entry => entry.id === 'tandem-providers');
  assert.ok(providersEntry?.config?.accounts);
  assert.ok(providersEntry?.config?.cpaPoolProviders?.includes('example-cpa'));
  const snapshot = accountSnapshot(
    providersEntry.config.accounts,
    [],
    undefined,
    [],
    providersEntry.config.cpaPoolProviders,
  );
  assert.ok(snapshot.accounts.some(account => account.id === 'cpa-pool-east' && account.provider === 'example-cpa'));
});
