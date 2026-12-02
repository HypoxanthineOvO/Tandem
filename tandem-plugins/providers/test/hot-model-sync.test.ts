import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { LlmAdapter, type LlmModelInfo } from '@deepseek-ai/dsh-llm';
import * as VspProviders from '../src/index.js';
import { DEFAULT_MODEL_ROUTING } from '../src/model-routing.js';

const provider = 'zai-coding-cn';
const existing = { provider, model: 'glm-5.3' };
const added = { provider, model: 'glm-5.4' };

class CatalogAdapter extends LlmAdapter {
  models = [existing.model];

  override async listModels(): Promise<LlmModelInfo[]> {
    return this.models.map(id => ({ provider, id, name: id }));
  }

  override async resolveModel(_provider: string, id: string) {
    assert.ok(this.models.includes(id));
    return { provider, id, name: id };
  }

  override async *stream(): AsyncIterable<never> {
    throw new Error('Unexpected inference request');
  }
}

for (const event of ['llm/adapters-updated', 'loader/volatile-update'] as const) {
  test(`refreshes the mounted Host subagent model pool on ${event}`, async t => {
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    await ctx.plugin(LlmRuntime);
    ctx.provide('credentials', { readRecord: async () => undefined } as never);
    ctx.provide('authorization', { registerFlow: () => () => {} } as never);
    ctx.provide('sessions', {} as never);
    ctx.provide('sessionQuery', {} as never);

    type Pool = { enabled: boolean; allowedModels: { provider: string; model: string }[] };
    let resolvePool: ((pool: Pool) => Pool) | undefined;
    const selection = {
      registerResolver: (resolver: (pool: Pool) => Pool) => {
        resolvePool = resolver;
        return async () => { resolvePool = undefined; };
      },
      current: () => {
        assert.ok(resolvePool);
        return resolvePool({ enabled: true, allowedModels: [] });
      },
    };
    ctx.provide('subagentModelSelection', selection as never);

    const adapter = new CatalogAdapter();
    ctx.llm.registerAdapter([provider], adapter);
    const initial = structuredClone(DEFAULT_MODEL_ROUTING);
    initial.subagentPool.models = [existing.model];
    let routing = initial;
    await ctx.plugin({ name: VspProviders.name, inject: VspProviders.inject, apply: VspProviders.apply }, {
      proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'https://fixture.invalid/',
      modelRouting: { get: () => routing },
    });
    await ctx.parallel('llm/adapters-updated');
    const current = () => selection.current().allowedModels.filter(route => route.provider === provider);
    assert.deepEqual(current(), [existing]);

    routing = structuredClone(initial);
    routing.models[added.model] = {
      id: added.model, name: added.model, vendor: 'Z.ai', family: 'glm', implementations: { [provider]: added },
    };
    routing.subagentPool.models.push(added.model);
    assert.deepEqual(current(), [existing]);
    adapter.models.push(added.model);
    if (event === 'llm/adapters-updated') await ctx.parallel(event);
    else await ctx.parallel(event, [['modelRouting']]);
    assert.deepEqual(current(), [existing, added]);
  });
}

for (const event of ['credentials/record-updated', 'credentials/reference-updated'] as const) {
  test(`refreshes the mounted Host subagent model pool on ${event}`, async t => {
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    await ctx.plugin(LlmRuntime);
    ctx.provide('credentials', { readRecord: async () => undefined } as never);
    ctx.provide('authorization', { registerFlow: () => () => {} } as never);
    ctx.provide('sessions', {} as never);
    ctx.provide('sessionQuery', {} as never);

    type Pool = { enabled: boolean; allowedModels: { provider: string; model: string }[] };
    let resolvePool: ((pool: Pool) => Pool) | undefined;
    const selection = {
      registerResolver: (resolver: (pool: Pool) => Pool) => {
        resolvePool = resolver;
        return async () => { resolvePool = undefined; };
      },
      current: () => {
        assert.ok(resolvePool);
        return resolvePool({ enabled: true, allowedModels: [] });
      },
    };
    ctx.provide('subagentModelSelection', selection as never);

    const adapter = new CatalogAdapter();
    ctx.llm.registerAdapter([provider], adapter);
    const initial = structuredClone(DEFAULT_MODEL_ROUTING);
    initial.subagentPool.models = [existing.model];
    const routing = structuredClone(initial);
    routing.models[added.model] = {
      id: added.model, name: added.model, vendor: 'Z.ai', family: 'glm', implementations: { [provider]: added },
    };
    routing.subagentPool.models.push(added.model);
    adapter.models = [existing.model];
    await ctx.plugin({ name: VspProviders.name, inject: VspProviders.inject, apply: VspProviders.apply }, {
      proxyUrl: '', usageCacheSeconds: 60, deviceLaunchFile: '', deviceBaseUrl: 'https://fixture.invalid/',
      modelRouting: { get: () => routing },
    });
    await ctx.parallel('llm/adapters-updated');
    const current = () => selection.current().allowedModels.filter(route => route.provider === provider);
    assert.deepEqual(current(), [existing]);

    adapter.models.push(added.model);
    await ctx.parallel(event as any, 'cred-subject');
    assert.deepEqual(current(), [existing, added]);
  });
}
