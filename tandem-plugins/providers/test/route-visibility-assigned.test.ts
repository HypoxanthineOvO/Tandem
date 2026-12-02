import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeRouteVisibility } from '../src/route-visibility.js';
import { ROUTE_EVENT_TYPE } from '../src/route-events-contract.js';

const assigned = { provider: 'openai-codex', model: 'gpt-6.1-terra', reasoningEffort: 'high' };
const fallback = { provider: 'example-alt-relay', model: 'kimi-for-coding' };
const descriptor = { type: 'subagent/descriptor', data: {
  agentProvider: assigned.provider, agentModel: assigned.model, agentReasoningEffort: assigned.reasoningEffort,
} };

test('initial assignment survives fallback, later selection and later descriptors', () => {
  const selected = { provider: 'zai-coding-cn', model: 'glm-5.3' };
  const result = summarizeRouteVisibility('child', {
    header: {},
    projections: { values: { modelSelection: { next: selected, lastUsed: fallback } } },
    events: [
      descriptor,
      { type: 'request/header', data: { header: { config: fallback } } },
      { type: 'model/selection', data: selected },
      { type: 'subagent/descriptor', data: { agentProvider: selected.provider, agentModel: selected.model } },
    ],
  });
  assert.deepEqual(result.assigned, assigned);
  assert.deepEqual(result.configured, selected);
  assert.deepEqual(result.prepared, fallback);
});

test('a redirected first request does not replace the delegated channel', () => {
  const requested = { provider: 'example-alt-relay', model: 'glm-5.3', reasoningEffort: 'max' };
  const actual = { ...requested, provider: 'zai-coding-cn' };
  const result = summarizeRouteVisibility('child', { header: {},
    projections: { values: { modelSelection: { next: actual, lastUsed: actual } } }, events: [
    { type: 'subagent/descriptor', data: { agentProvider: requested.provider, agentModel: requested.model, agentReasoningEffort: requested.reasoningEffort } },
    { type: 'request/header', data: { header: { config: actual } } },
  ] });
  assert.deepEqual(result.assigned, requested);
  assert.deepEqual(result.configured, actual);
  assert.deepEqual(result.prepared, actual);
});

test('forked assignment comes only from the child descriptor after the inherited prefix', () => {
  const result = summarizeRouteVisibility('child', {
    header: {}, inheritedEventCount: 2,
    events: [
      { type: 'subagent/descriptor', data: { agentProvider: fallback.provider, agentModel: fallback.model } },
      { type: 'request/header', data: { header: { config: fallback } } },
      descriptor,
    ],
  });
  assert.deepEqual(result.assigned, assigned);
  assert.equal(result.actual, undefined);
});

test('headers, selections and mirrored receipts cannot supply a missing initial assignment', () => {
  const result = summarizeRouteVisibility('parent', {
    header: { config: assigned },
    projections: { values: { modelSelection: { next: assigned, lastUsed: assigned } } },
    events: [
      { type: 'model/selection', data: assigned },
      { type: 'request/header', data: { header: { config: assigned } } },
      { type: ROUTE_EVENT_TYPE, data: { version: 1, sessionId: 'descendant', requested: assigned,
        previous: assigned, actual: fallback, reasonCode: 'PROVIDER_FAILURE', at: 1000, turn: 1, step: 1, attempt: 1 } },
    ],
  });
  assert.equal(result.assigned, undefined);
  assert.deepEqual(result.prepared, assigned);
  assert.equal(result.history[0].sessionId, 'descendant');
});

test('an incomplete first descriptor stays unassigned instead of borrowing later metadata', () => {
  for (const data of [{}, { agentProvider: assigned.provider }, { agentModel: assigned.model }]) {
    const result = summarizeRouteVisibility('child', { header: {}, events: [
      { type: 'subagent/descriptor', data },
      descriptor,
      { type: 'request/header', data: { header: { config: assigned } } },
    ] });
    assert.equal(result.assigned, undefined);
  }
});

test('an assignment without an explicit reasoning effort does not borrow the provider default', () => {
  const result = summarizeRouteVisibility('child', { header: {}, events: [
    { type: 'subagent/descriptor', data: { agentProvider: assigned.provider, agentModel: assigned.model } },
    { type: 'request/header', data: { header: { config: assigned } } },
  ] });
  assert.deepEqual(result.assigned, { provider: assigned.provider, model: assigned.model });
  assert.equal(result.prepared?.reasoningEffort, 'high');
});
