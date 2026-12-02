import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { expertRoutingGuide } from '../src/delegation.js';
import { UNATTENDED_DECISION_GUIDE } from '../src/recovery-policy.js';
import { policy, routing } from './prompt-fixture.js';
import { recoveryGuide } from '../src/recovery-guide.js';

test('Chinese model-visible prompts match the recorded configuration-driven snapshot', () => {
  const expected = JSON.parse(readFileSync(new URL('./prompts.expected.json', import.meta.url), 'utf8'));
  const previous = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
  try {
    assert.deepEqual({ guide: expertRoutingGuide(routing, policy), unattended: UNATTENDED_DECISION_GUIDE, recovery: recoveryGuide({}) }, expected);
  } finally {
    if (previous !== undefined) process.env.DSH_HOME = previous;
  }
});

test('recovery guidance includes unattended decision rules when enabled', () => {
  const normal = recoveryGuide({});
  assert.match(normal, /provider_capacity 查看本地共享池/);
  assert.equal(recoveryGuide({ unattendedDecisions: true }), normal + '\n' + UNATTENDED_DECISION_GUIDE);
});

test('resident guide stays role-focused regardless of fallback channels, retries and role overrides', () => {
  const before = expertRoutingGuide(routing, policy);
  // No configured channel, model pair, retry budget or interval may reach the guide.
  assert.doesNotMatch(before, /example-alt-relay\/k3.1-pro|zai-coding-cn\/glm-5.3/);
  assert.doesNotMatch(before, /备用规则|（渠道 |effort=[a-z]+|次\/\d+ 分钟/);
  assert.match(before, /重试和来源切换由配置执行/);
  const changed = expertRoutingGuide(routing, { ...policy, primaryRecheckMs: 120_000,
    retry: { maxRetries: 3, baseDelayMs: 2000, fallbackOnTransient: true },
    gpt: { ...policy.gpt, other: [{ provider: 'kimi-coding', model: 'k3.1-pro' }] },
    roles: { consultant: { stop: false }, reviewer: { gptMaxHops: 3 }, writing: { gemini: [] } },
  });
  assert.equal(changed, before);
  assert.equal(expertRoutingGuide(routing, policy, undefined, true), before);
});
