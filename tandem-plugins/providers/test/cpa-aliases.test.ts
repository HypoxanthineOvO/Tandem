import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { installCpaCatalogAliases, type CpaAliasRuntime } from '../src/cpa-aliases.js';
const req = createRequire(new URL('../package.json', import.meta.url));
const load = (name: string) => import(req.resolve(name));
test('catalog-only CPA aliases let preflight inspect the bare default without choosing or dispatching an account', async () => {
  const calls: string[] = [];
  const runtime: CpaAliasRuntime = {
    listModels: async provider => ['cpa1', 'cpa2'].map(prefix => ({ provider, id: `${prefix}/claude-opus-5-5`, name: `Claude Opus 5.5 · ${prefix.toUpperCase()}`, inputModalities: prefix === 'cpa1' ? ['text', 'image'] : ['text'] })),
    resolveModelInfo: async (provider, id) => { calls.push(id); assert.match(id, /^cpa[12]\//); return { provider, id, name: 'Claude Opus 5.5', context: { contextWindow: id.startsWith('cpa1') ? 1000000 : 200000 }, inputModalities: id.startsWith('cpa1') ? ['text', 'image'] : ['text'], reasoning: { efforts: (id.startsWith('cpa1') ? ['low', 'medium', 'high'] : ['low', 'medium']).map(id => ({ id })), defaultEffort: 'medium' } }; },
  };
  const beforeList = runtime.listModels, beforeResolve = runtime.resolveModelInfo;
  const dispose = installCpaCatalogAliases(runtime);
  const list = await runtime.listModels('anthropic');
  assert.equal(list.length, 3); assert.deepEqual(list.at(-1)!.inputModalities, ['text']);
  const resolved = await runtime.resolveModelInfo('anthropic', 'claude-opus-5-5');
  assert.equal(resolved.id, 'claude-opus-5-5'); assert.equal(resolved.context!.contextWindow, 200000); assert.deepEqual(resolved.reasoning!.efforts.map(item => item.id), ['low', 'medium']); assert.deepEqual(resolved.inputModalities, ['text']);
  assert.deepEqual(calls, ['cpa1/claude-opus-5-5', 'cpa2/claude-opus-5-5']);
  dispose(); assert.equal(runtime.listModels, beforeList); assert.equal(runtime.resolveModelInfo, beforeResolve);
});
test('configured bare aliases and every non-CPA provider are left unchanged; cancellation prevents peer lookup', async () => {
  let calls = 0;
  const runtime: CpaAliasRuntime = { listModels: async provider => [{ provider, id: 'claude-opus-5-5', name: 'native alias' }], resolveModelInfo: async (provider, id) => { calls++; return { provider, id, name: 'native alias' }; } };
  installCpaCatalogAliases(runtime);
  assert.equal((await runtime.listModels('anthropic')).length, 1);
  assert.equal((await runtime.resolveModelInfo('anthropic', 'claude-opus-5-5')).name, 'native alias');
  assert.equal((await runtime.resolveModelInfo('other', 'claude-opus-5-5')).provider, 'other');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(runtime.resolveModelInfo('anthropic', 'claude-opus-5-5', abort.signal), { name: 'AbortError' }); assert.equal(calls, 2);
});
test('real native LlmRuntime advertises/resolves the automatic alias, dispatch remains exact-prefixed, and unload restores native catalogs', async () => {
  const { Context } = await import(createRequire(req.resolve('@deepseek-ai/dsh-tools')).resolve('@deepseek-ai/cordis'));
  const ctx = new Context();
  try {
    const mod = await load('@deepseek-ai/dsh-llm'); await ctx.plugin(mod.default ?? mod);
    const dispatched: string[] = [];
    const adapter = new class extends mod.LlmAdapter {
      constructor() { super(ctx); }
      listModels(provider: string) { return Promise.resolve(['cpa1', 'cpa2'].map(prefix => ({ provider, id: `${prefix}/claude-opus-5-5`, name: 'Claude Opus 5.5' }))); }
      resolveModel(provider: string, id: string) { if (!/^cpa[12]\//.test(id)) throw new Error('native adapter accepts exact account prefixes only'); return Promise.resolve({ provider, id, name: 'Claude Opus 5.5', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' } }); }
      async *stream(options: { model: string }) { dispatched.push(options.model); yield { type: 'finish', reason: { kind: 'stop' } }; }
    }();
    ctx.llm.registerAdapter(['anthropic'], adapter);
    const runtime = ctx.llm as CpaAliasRuntime;
    const dispose = installCpaCatalogAliases(runtime);
    assert.ok((await ctx.llm.listModels('anthropic')).some((model: { id: string }) => model.id === 'claude-opus-5-5'));
    assert.equal((await ctx.llm.resolveModelInfo('anthropic', 'claude-opus-5-5')).id, 'claude-opus-5-5');
    assert.equal(dispatched.length, 0);
    // Actual prepared calls use the scheduler's exact prefix, not the metadata alias.
    const prepared = await ctx.llm.prepareCall({ provider: 'anthropic', model: 'cpa2/claude-opus-5-5', reasoningEffort: 'medium' });
    assert.equal(prepared.config.model, 'cpa2/claude-opus-5-5');
    dispose();
    assert.equal((await ctx.llm.listModels('anthropic')).length, 2);
    await assert.rejects(ctx.llm.resolveModelInfo('anthropic', 'claude-opus-5-5'), /exact account prefixes/);
  } finally { await ctx.fiber.dispose(); }
});
test('automatic alias metadata intersects update capabilities/caps and omits context when either account is unknown', async () => {
  let complete = false;
  const runtime: CpaAliasRuntime = {
    listModels: async provider => ['cpa1', 'cpa2'].map(prefix => ({ provider, id: `${prefix}/claude-opus-5-5`, name: 'Claude Opus 5.5' })),
    resolveModelInfo: async (provider, id) => ({ provider, id, name: 'Claude Opus 5.5',
      ...(id.startsWith('cpa1') || complete ? { context: { contextWindow: id.startsWith('cpa1') ? 1000000 : 200000 }, defaultMaxTokens: id.startsWith('cpa1') ? 8192 : 4096 } : {}),
      ...(id.startsWith('cpa1') || complete ? { systemPromptUpdate: 'in-history' } : {}),
      toolUpdate: id.startsWith('cpa1') ? 'in-history' : 'addition-only',
    }),
  };
  installCpaCatalogAliases(runtime);
  const partial = await runtime.resolveModelInfo('anthropic', 'claude-opus-5-5');
  assert.equal(partial.context, undefined); assert.equal(partial.defaultMaxTokens, undefined); assert.equal(partial.systemPromptUpdate, undefined); assert.equal(partial.toolUpdate, 'addition-only');
  complete = true;
  const both = await runtime.resolveModelInfo('anthropic', 'claude-opus-5-5');
  assert.equal(both.context!.contextWindow, 200000); assert.equal(both.defaultMaxTokens, 4096); assert.equal(both.systemPromptUpdate, 'in-history'); assert.equal(both.toolUpdate, 'addition-only');
});
