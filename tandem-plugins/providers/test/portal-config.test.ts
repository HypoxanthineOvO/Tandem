import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portalForOrigin, projectPortalUi } from '../src/portal-config.js';
const config = (returnUrl = 'https://portal.example.net/start?view=agents', visibleOrigins: unknown = ['https://workspace.example.net:9443']) => ({ portal: { visibleOrigins, returnUrl, label: 'Workspace home' } });
test('F03 arbitrary origins and return paths are profile data; absent settings stay hidden', () => {
  assert.deepEqual(projectPortalUi(undefined), {}); assert.deepEqual(projectPortalUi({}), {});
  const ui = projectPortalUi(config());
  assert.equal(portalForOrigin(ui, 'https://workspace.example.net:9443')?.returnUrl, 'https://portal.example.net/start?view=agents');
  assert.equal(portalForOrigin(ui, 'https://workspace.example.net'), undefined);
  assert.equal(portalForOrigin(ui, 'http://workspace.example.net:9443'), undefined);
  assert.equal(portalForOrigin(ui, 'https://workspace.example.net.evil:9443'), undefined);
  assert.ok(portalForOrigin(config('http://localhost:62000/home', ['http://127.0.0.1:62001']), 'http://127.0.0.1:62001'));
});
test('F03 public projection includes only whitelisted portal fields', () => {
  const ui = projectPortalUi({ ...config(), otherSecret: 'not-public', portal: { ...config().portal, credentialRef: 'not-public', password: 'not-public' } });
  assert.deepEqual(ui, config());
  assert.equal(JSON.stringify(ui).includes('not-public'), false);
});
test('F03 rejects userinfo, scripting schemes, relative URLs and ambiguous authority input', () => {
  for (const value of ['javascript:alert(1)', 'data:text/html,test', '//portal.example.net/', '/home', 'https://name:password@portal.example.net/', 'https://@portal.example.net/', 'https://portal.example.net\\@other.example.net/', 'https://portal.example.net/\npath']) {
    assert.deepEqual(projectPortalUi(config(value)), {}, value);
    assert.deepEqual(projectPortalUi(config('https://portal.example.net/', [value])), {}, value);
  }
});
test('F03 only pure complete origins can enable navigation', () => {
  for (const origin of ['https://workspace.example.net/path', 'https://workspace.example.net/?view=x', 'https://workspace.example.net/#home', 'https://*.example.net', 'workspace.example.net', 'https://name@workspace.example.net/']) assert.deepEqual(projectPortalUi(config(undefined, [origin])), {}, origin);
  assert.deepEqual(projectPortalUi(config(undefined, [])), {});
  assert.deepEqual(projectPortalUi(config(undefined, ['https://workspace.example.net', 42])), {});
});
test('F03 rejects token-like query parameters but preserves ordinary public parameters', () => {
  for (const key of ['token', 'access_token', 'refreshToken', 'API-Key', 'authorization', 'password', 'client_secret', 'bearer', 'customToken', 'api%5Fkey', 'access%5Btoken%5D']) {
    assert.deepEqual(projectPortalUi(config(`https://portal.example.net/?${key}=value`)), {}, key);
  }
  assert.ok(projectPortalUi(config('https://portal.example.net/?view=agents&theme=light')).portal);
});
