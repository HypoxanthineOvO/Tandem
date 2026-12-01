/** Standalone Session list index for profiles without the Session Remote. */
import type { SessionPersistenceListOptions, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SessionListIndex, type ListIndexConfig } from './list-index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionListIndex: {
      list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]>
    }
  }
}

/** Cordis entry for the headless Session list index. */
export const name = 'session-list-index'

/** Services required to index the stored Session directory. */
export const inject = ['sessions', 'agents', 'sessionPersistence']

/** Scheduling policy for the index. */
export const Config: z<Partial<ListIndexConfig>, ListIndexConfig> = z.object({
  recentWindowMs: z.natural().min(1).default(172800000),
  refreshMs: z.natural().min(100).default(60000),
  rebuildDelayMs: z.natural().min(1).default(100),
  writeDelayMs: z.natural().min(1).default(1000),
})

/**
 * Provide the index to directory consumers in this profile.
 * @param ctx - profile context with the Session store and persistence.
 * @param config - index scheduling policy.
 */
export function apply(ctx: Context, config: Partial<ListIndexConfig>): void {
  const index = new SessionListIndex(ctx, Config(config), () => {})
  ctx.effect(() => ctx.reflect.provide('sessionListIndex', index), 'session-list-index provider')
}
