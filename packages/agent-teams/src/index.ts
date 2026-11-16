/** External Host plugin; profile owns personas and tool composition. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CollaborationAdmission, CollaborationHumanPolicy } from './authority.ts'
import { CollaborationHumanObserver } from './parent-report.ts'
import { CollaborationHost, type CollaborationConfig } from './host.ts'
import { registerRemote } from './remote.ts'
import { snapshotText } from './snapshot.ts'
import { READONLY_ALLOW, WORKER_DENY } from './tool-permissions.ts'
import { inheritedRouting } from './routing.ts'
import { createSettings } from './settings.ts'
import { registerRecovery } from './recovery.ts'
import { registerTools } from './tools.ts'
import { registerApi, runtimeReader } from './api.ts'
export const name = 'tandem-agent-teams'
export const inject = ['sessions','agents','subagents','userQuestions','tools','sessionQuery','llm']
export const Config = z.object({
  dataDir: z.string().default(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'collaboration')),
  roleManualDir: z.string().default(''),
  promptLocale: z.union([z.const('en'),z.const('zh')]).default('en'),
  expertRouting: z.any().default(inheritedRouting()).volatile(),
  recovery: z.any().default({}),
  maxManagers: z.number().min(1).max(16).step(1).default(4),
  executorQuietMs: z.number().min(1).step(1).default(900000), managerQuietMs: z.number().min(1).step(1).default(1800000),
  streamSilentMs: z.number().min(1).step(1).default(600000), retryContinuousMs: z.number().min(1).step(1).default(1800000),
  tickMs: z.number().min(1).step(1).default(60000), recoveringMs: z.number().min(0).step(1).default(60000),
  clientPollMs: z.number().min(1000).step(1).default(3000),
  readonlyAllow: z.array(z.string()).default(READONLY_ALLOW), workerDeny: z.array(z.string()).default(WORKER_DENY),
})
export function apply(ctx: Context, config: CollaborationConfig & Record<string, any>): void {
  ctx.plugin(CollaborationAdmission, { maxManagers: config.maxManagers })
  ctx.plugin(CollaborationHumanPolicy)
  ctx.plugin(CollaborationHumanObserver)
  ctx.plugin(CollaborationHost, config)
  const settings = createSettings(ctx, config), gate = registerRecovery(ctx, config)
  ctx.inject(['collaborationHost'], scope => {
    const host = scope.collaborationHost
    const readRuntime = runtimeReader(host, scope)
    registerRemote(scope, host)
    registerApi(scope, settings, readRuntime)
    registerTools(scope, config, settings, gate, readRuntime)
    scope.effect(() => scope.tools.register(defineTool({ name: 'collab_status', description: 'Read the true collaboration tree, own actual model receipts, task cards, decisions and mechanical health. Read-only; do not poll while children are working.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, isConcurrencySafe: () => true,
      async execute(_args, exec) { if (!exec.agent) throw new Error('collab_status requires a live calling agent'); return snapshotText(await host.snapshot(exec.agent.id)) },
      presentCall: () => ({ card: 'generic', title: 'Collaboration status' }),
    })), 'hypo-collab: read-only tree tool')
  })
}
