import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProviderPolicyController, planProviderPolicy, type PolicyRuntime } from '../src/provider-policy.js';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';

const groups = [
  { id: 'devin', name: 'Devin', models: [{ id: 'gemini-4-argon', name: 'Gemini 4 Argon' }] },
  { id: 'kimi-coding', name: 'Kimi', models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }] },
];
const gemini = { provider: 'devin', model: 'gemini-4-argon' };
const kimi = { provider: 'kimi-coding', model: 'k3.1-pro' };
const failure: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty' } } };
async function* emit(chunk: StreamChunk) { yield chunk; }

test('Gemini retries eight empty responses over minute-scale backoff on the same route then stops', async () => {
  const runtime: PolicyRuntime = { listProviders: () => groups, listModels: async p => groups.find(g => g.id === p)!.models, resolveModelInfo: async () => ({}), stream: () => emit(failure) };
  const retries: number[] = [];
  const controller = createProviderPolicyController(runtime, { domesticFallback: () => kimi, sleep: async () => {}, onRetry: event => { retries.push(event.retry); } });
  const agent = { session: { id: 'gemini-test' } }, signal = new AbortController().signal;
  const event = { agent, signal, turn: 1, step: 1 };
  assert.deepEqual(planProviderPolicy(gemini, groups, kimi), [gemini]);
  for (let attempt = 0; attempt < 9; attempt++) {
    const selected = await controller.request(event, async () => gemini);
    assert.deepEqual(selected, gemini);
    for await (const _chunk of controller.stream({ ...selected, messages: [], signal, sessionId: agent.session.id as never }, () => emit(failure))) { /* drain */ }
    const retry = await controller.requestError({ ...event, provider: 'devin', failure: { code: 'EMPTY_RESPONSE' } }, async () => undefined);
    assert.deepEqual(retry, attempt < 8 ? { kind: 'retry' } : undefined);
  }
  assert.deepEqual(retries, [1, 2, 3, 4, 5, 6, 7, 8]);
});
