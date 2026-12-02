import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatFileMentions } from '@deepseek-ai/dsh-client-ui-chat/client';
import { apply } from '../src/client.js';

function bench() {
  const opened: unknown[][] = [];
  let service: ChatFileMentions | undefined;
  const ctx = {
    sessions: { list: { getSnapshot: () => ({ byId: { original: { cwd: '/work/original' }, other: { cwd: '/work/other' } } }) } },
    sidebarRight: { openResourceIn: (...args: unknown[]) => opened.push(args) },
    locale: { register: () => () => {}, bind: () => (_key: string, data: {path: string}) => `Preview file: ${data.path}` },
    effect: (effect: () => unknown) => effect(),
    provide: (name: string, value: ChatFileMentions) => { assert.equal(name, 'chatPathMentions'); service = value; },
  };
  apply(ctx as never);
  return { service: service!, opened };
}

test('a historical message always opens its owning session, including line navigation', () => {
  const b = bench();
  const resolver = b.service.forClosing({} as never, 'original' as never)!;
  const mention = resolver.resolve('src/main.py:42')!;
  mention.open();
  assert.deepEqual(b.opened, [['original', 'dsh-resource://file/session/original/src/main.py', { params: { line: 42 } }]]);
  assert.equal(mention.title, 'src/main.py');
  assert.match(mention.label, /src\/main.py:42/);
});

test('a missing session never falls back to another project', () => {
  const b = bench();
  assert.equal(b.service.forClosing({} as never, 'missing' as never), undefined);
  assert.deepEqual(b.opened, []);
});

test('literal-no-suffix-paths', () => {
  const b = bench();
  const resolver = b.service.forClosing({} as never, 'original' as never)!;
  for (const value of ['目录/中文.md', 'Makefile', 'reports/100%.md', 'reports/100%20.md']) {
    const mention = resolver.resolve(value);
    assert.ok(mention, value);
    assert.equal(mention.title, value);
    mention.open();
  }
  assert.deepEqual(b.opened, [
    ['original', 'dsh-resource://file/session/original/%E7%9B%AE%E5%BD%95/%E4%B8%AD%E6%96%87.md', {}],
    ['original', 'dsh-resource://file/session/original/Makefile', {}],
    ['original', 'dsh-resource://file/session/original/reports/100%25.md', {}],
    ['original', 'dsh-resource://file/session/original/reports/100%2520.md', {}],
  ]);
  for (const value of ['make build', 'object.property', 'application/json']) assert.equal(resolver.resolve(value), undefined);
});

test('a possible file is handed to native preview in its owning session even if it is missing', () => {
  const b = bench();
  const resolver = b.service.forClosing({} as never, 'original' as never)!;
  resolver.resolve('tool.json')!.open();
  assert.deepEqual(b.opened, [['original', 'dsh-resource://file/session/original/tool.json', {}]]);
});

test('audio tokens open natively and external URLs remain delegated to native rendering', () => {
  const b = bench();
  const resolver = b.service.forClosing({} as never, 'other' as never)!;
  resolver.resolve('audio/中文 配音.wav')!.open();
  assert.deepEqual(b.opened, [['other', 'dsh-resource://file/session/other/audio/%E4%B8%AD%E6%96%87%20%E9%85%8D%E9%9F%B3.wav', {}]]);
  assert.equal(resolver.resolve('https://example.com/video.mp4'), undefined);
});
