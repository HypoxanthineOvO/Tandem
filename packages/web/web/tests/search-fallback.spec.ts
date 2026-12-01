/** Ordered search fallback through `searchFallbackProviders`. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime, { WebError, type WebSearchProvider, type WebSearchResult } from '@deepseek-ai/dsh-web'

function result(marker: string): WebSearchResult {
  return { content: marker, sources: [{ url: `https://${marker}.test` }], truncated: false }
}

function provider(id: string, search: () => Promise<WebSearchResult>, available = true): WebSearchProvider & { calls: number } {
  const entry = {
    id,
    calls: 0,
    available: () => available,
    search: () => { entry.calls++; return search() },
  }
  return entry
}

function httpFailure(status: number): () => Promise<WebSearchResult> {
  return () => Promise.reject(new WebError(`API error (HTTP ${status})`, 'WEB_PROVIDER_ERROR'))
}

async function mount(config: { searchProvider?: string; searchFallbackProviders?: string[] }): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, config)
  return ctx
}

describe('web search fallback chain', () => {
  it.each([401, 402, 429, 500, 503])('moves to the next provider after HTTP %i', async (status) => {
    const ctx = await mount({ searchProvider: 'deepseek-official', searchFallbackProviders: ['fixture-messages'] })
    const primary = provider('deepseek-official', httpFailure(status))
    const backup = provider('fixture-messages', () => Promise.resolve(result('cpa')))
    ctx.web.registerSearchProvider(primary)
    ctx.web.registerSearchProvider(backup)
    await expect(ctx.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'cpa' })
    expect([primary.calls, backup.calls]).toEqual([1, 1])
    await ctx.fiber.dispose()
  })

  it('does not call fallbacks when the primary succeeds', async () => {
    const ctx = await mount({ searchProvider: 'a', searchFallbackProviders: ['b'] })
    const b = provider('b', () => Promise.resolve(result('b')))
    ctx.web.registerSearchProvider(provider('a', () => Promise.resolve(result('a'))))
    ctx.web.registerSearchProvider(b)
    await expect(ctx.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'a' })
    expect(b.calls).toBe(0)
    await ctx.fiber.dispose()
  })

  it('tries providers in configured order and skips unregistered or unavailable ones', async () => {
    const ctx = await mount({ searchProvider: 'a', searchFallbackProviders: ['missing', 'off', 'b', 'c'] })
    const c = provider('c', () => Promise.resolve(result('c')))
    ctx.web.registerSearchProvider(provider('a', httpFailure(402)))
    ctx.web.registerSearchProvider(provider('off', () => Promise.resolve(result('off')), false))
    ctx.web.registerSearchProvider(provider('b', () => Promise.reject(new TypeError('fetch failed'))))
    ctx.web.registerSearchProvider(c)
    await expect(ctx.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'c' })
    expect(c.calls).toBe(1)
    await ctx.fiber.dispose()
  })

  it('continues when the configured primary is not registered', async () => {
    const ctx = await mount({ searchProvider: 'gone', searchFallbackProviders: ['b'] })
    ctx.web.registerSearchProvider(provider('b', () => Promise.resolve(result('b'))))
    await expect(ctx.web.search({ query: 'q' })).resolves.toMatchObject({ content: 'b' })
    await ctx.fiber.dispose()
  })

  it('reports every failure when the whole chain fails', async () => {
    const ctx = await mount({ searchProvider: 'a', searchFallbackProviders: ['b', 'missing'] })
    ctx.web.registerSearchProvider(provider('a', httpFailure(402)))
    ctx.web.registerSearchProvider(provider('b', httpFailure(503)))
    const error = await ctx.web.search({ query: 'q' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WebError)
    expect(error).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect((error as WebError).message).toBe(
      'every configured web search provider failed:\n- a: API error (HTTP 402)\n- b: API error (HTTP 503)\n- missing: not registered',
    )
    await ctx.fiber.dispose()
  })

  it('stops on cancellation instead of falling back', async () => {
    const ctx = await mount({ searchProvider: 'a', searchFallbackProviders: ['b'] })
    const b = provider('b', () => Promise.resolve(result('b')))
    ctx.web.registerSearchProvider(provider('a', () => Promise.reject(new WebError('aborted', 'WEB_ABORTED'))))
    ctx.web.registerSearchProvider(b)
    await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(b.calls).toBe(0)
    await ctx.fiber.dispose()
  })

  it('keeps single-provider errors unchanged when no fallback is configured', async () => {
    const ctx = await mount({ searchProvider: 'a' })
    ctx.web.registerSearchProvider(provider('a', httpFailure(402)))
    await expect(ctx.web.search({ query: 'q' })).rejects.toThrow('API error (HTTP 402)')
    await ctx.fiber.dispose()
  })
})
