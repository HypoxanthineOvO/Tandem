/** Authenticated workspace-contained audio preview host. */
import type { Context } from '@deepseek-ai/cordis'
import { registerAudioRoutes, type AudioRouteContext } from './audio-route.ts'
export const name = '@tandem-dsh/sidebar-audio'
export const inject = ['webServer', 'sessions', 'connection', 'fs', 'workingDirectory', 'sessionQuery']
export function apply(ctx: Context): void {
 ctx.effect(() => registerAudioRoutes(ctx as unknown as AudioRouteContext), 'dsh-audio-preview: media routes')
}
