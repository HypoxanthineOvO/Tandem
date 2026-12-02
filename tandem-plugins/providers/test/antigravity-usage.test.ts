import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAntigravityUsage } from '../src/antigravity-usage.js';

test('reports provider quota and actual free tier without inventing missing values', async () => {
  const request = (async (url: string | URL | Request) => new Response(JSON.stringify(String(url).includes('fetchAvailableModels')
    ? { models: { 'gemini-3.8-flash-high': { quotaInfo: { remainingFraction: 0.75, resetTime: '2026-11-03T12:33:05Z' } } } }
    : { paidTier: { id: 'free-tier' } }), { status: 200 })) as typeof fetch;
  const result = await readAntigravityUsage('synthetic', 'test-project', request);
  assert.equal(result.plan, 'Starter / Free'); assert.equal(result.windows[0]?.usedPercent, 25);
  const empty = (async () => new Response('{}', { status: 200 })) as typeof fetch;
  assert.equal((await readAntigravityUsage('synthetic', 'test-project', empty)).state, 'unavailable');
});

test('uses the gateway client identity and shows distinct upstream model quotas', async () => {
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('user-agent'), 'antigravity/cli/test');
    assert.equal(new URL(String(url)).hostname, 'daily-cloudcode-pa.googleapis.com');
    return new Response(JSON.stringify(String(url).includes('fetchAvailableModels') ? { models: {
      'gemini-4-argon-medium': { quotaInfo: { remainingFraction: 0.5 } },
      'gemini-3.8-flash-high': { quotaInfo: { remainingFraction: 0.75 } },
      'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1 } },
      'gpt-oss-120b-medium': { quotaInfo: { remainingFraction: 0.25 } },
    } } : {paidTier:{id:'g1-pro-tier'}}));
  }) as typeof fetch;
  const result = await readAntigravityUsage('synthetic','project',request,undefined,'antigravity/cli/test');
  assert.equal(result.plan,'Pro');
  assert.deepEqual(result.windows.map(w=>[w.label,w.usedPercent]),[['gemini-4-argon-medium',50],['gemini-3.8-flash-high',25],['claude-opus-5-5-high',0],['gpt-oss-120b-medium',75]]);
});
