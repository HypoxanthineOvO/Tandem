import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInlineFile, fileResource } from '../src/paths.js';

for (const [text, expected] of [
  ['outputs/final.mp4', { path: 'outputs/final.mp4' }],
  ['./audio/voice.wav', { path: './audio/voice.wav' }],
  ['images/中文 图片.png', { path: 'images/中文 图片.png' }],
  ['docs/My Notes.md#L42-L46', { path: 'docs/My Notes.md', line: 42 }],
  ['src/main.py:42', { path: 'src/main.py', line: 42 }],
  ['src/main.ts:42:5', { path: 'src/main.ts', line: 42 }],
  ['C:\\work\\file.ts:2', { path: 'C:\\work\\file.ts', line: 2 }],
  ['../clips/final.webm', { path: '../clips/final.webm' }],
  ['/home/me/final.mp4', { path: '/home/me/final.mp4' }],
  ['final.mp4', { path: 'final.mp4' }],
  ['README.md', { path: 'README.md' }],
  ['outputs/file%23part%3F.mp4', { path: 'outputs/file%23part%3F.mp4' }],
  ['outputs/%ZZ.mp4', { path: 'outputs/%ZZ.mp4' }],
  ['outputs/%00.mp4', { path: 'outputs/%00.mp4' }],
  ['project/Makefile:9', { path: 'project/Makefile', line: 9 }],
] as const) test(`recognizes complete file token ${text}`, () => assert.deepEqual(parseInlineFile(text), expected));

for (const text of [
  'https://example.com/final.mp4', 'http://example.com/a.wav', 'mailto:a@b.com', '#L42',
  '//host/video.mp4', 'javascript:alert(1).js', 'file:///tmp/final.mp4',
  'python src/main.py', 'ffmpeg -i inputs/a.mp4 outputs/final.mp4',
  'cat outputs/a.txt', 'npm run/build.js', 'outputs/a.mp4 && echo hello',
  'outputs/*.mp4', '$(pwd)/a.mp4', '${HOME}/a.mp4', '~/a.mp4',
  'object.property', 'application/json', 'outputs', 'outputs/no-extension',
  'outputs/a.mp4#section', 'outputs/a.mp4?download=1', 'outputs/a.mp4#L0',
  'outputs/a.mp4#L5-L3', 'outputs/a.mp4:9007199254740992',
  'make src/main.o', ' outputs/a.mp4', 'outputs/a.mp4\n',
]) test(`leaves non-file or ambiguous token inert: ${JSON.stringify(text)}`, () => assert.equal(parseInlineFile(text), undefined));

test('encodes Chinese, spaces and fragments within the owning session', () => {
  assert.equal(fileResource('session/1', './输出/my #1?.mp4'), 'dsh-resource://file/session/session%2F1/%E8%BE%93%E5%87%BA/my%20%231%3F.mp4');
  assert.equal(fileResource('other', 'outputs/final.mp4'), 'dsh-resource://file/session/other/outputs/final.mp4');
});
