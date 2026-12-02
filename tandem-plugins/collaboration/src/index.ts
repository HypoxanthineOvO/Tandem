/** External Host plugin; profile owns personas and tool composition. */
import type { Context } from '@deepseek-ai/cordis'
import type { CheckpointProvider } from '@deepseek-ai/dsh-compaction'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CollaborationAdmission, CollaborationHumanPolicy } from './authority.ts'
import { CollaborationHost, type CollaborationConfig } from './host.ts'
import { registerRemote } from './remote.ts'
import { registerTreeFollow } from './tree-follow.ts'
import { snapshotText } from './snapshot.ts'
import { taskStatusText } from './task-status-text.ts'
import { cardCoverage } from './task-dialogue.ts'
import { createCompactionCheckpointProvider } from './compaction-checkpoint.ts'
import { object } from './util.ts'
import { READONLY_ALLOW, WORKER_DENY } from './tool-permissions.ts'
export const name = 'hypo-collaboration'
export const inject = ['sessions','agents','subagents','userQuestions','tools','sessionQuery']
export const Config = z.object({
  dataDir: z.string().default(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'collaboration')),
  maxManagers: z.number().min(1).max(16).step(1).default(4),
  executorQuietMs: z.number().min(1).step(1).default(900000), managerQuietMs: z.number().min(1).step(1).default(1800000),
  streamSilentMs: z.number().min(1).step(1).default(600000), retryContinuousMs: z.number().min(1).step(1).default(1800000),
  tickMs: z.number().min(1).step(1).default(60000), recoveringMs: z.number().min(0).step(1).default(60000),
  inspectionOperationMs: z.number().min(1).max(60000).step(1).default(5000),
  inactiveAfterMs: z.number().min(0).step(1).default(172800000),
  snapshotTtlMs: z.number().min(0).step(1).default(1500),
  coldIndexSize: z.number().min(1).max(100000).step(1).default(4096),
  summaryBackgroundMs: z.number().min(0).step(1).default(25),
  topologyConcurrency: z.number().min(1).max(32).step(1).default(8),
  treeColdConcurrency: z.number().min(1).max(32).step(1).default(4),
  treeColdPerRoot: z.number().min(1).max(32).step(1).default(2),
  treeRetryMs: z.number().min(1).max(60000).step(1).default(5000),
  treeReadDeadlineMs: z.number().min(1).max(120000).step(1).default(10000),
  treeBuildDeadlineMs: z.number().min(1).max(120000).step(1).default(30000),
  treeDetailCacheMs: z.number().min(0).max(300000).step(1).default(300000),
  clientPollMs: z.number().min(1000).step(1).default(3000),
  readonlyAllow: z.array(z.string()).default(READONLY_ALLOW), workerDeny: z.array(z.string()).default(WORKER_DENY),
})
export function apply(ctx: Context, config: CollaborationConfig): void {
  ctx.plugin(CollaborationAdmission, { maxManagers: config.maxManagers })
  ctx.plugin(CollaborationHumanPolicy)
  ctx.plugin(CollaborationHost, config)
  ctx.inject(['collaborationHost'], scope => {
    const host = scope.collaborationHost
    const checkpoint: CheckpointProvider = createCompactionCheckpointProvider(
      (owner, throughSeq, signal) => host.readAcceptedCard(owner, throughSeq, signal),
      (owner, throughSeq) => host.missingTaskCheckpoint(owner, throughSeq),
    )
    scope.provide('compactionCheckpointProvider', checkpoint)
    registerRemote(scope, host, host)
    registerTreeFollow(scope, host)
    scope.effect(() => scope.tools.register(defineTool({ name: 'collab_status', description: 'Read the true collaboration tree, own actual model receipts, task cards, decisions and mechanical health. Read-only; do not poll while children are working.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, isConcurrencySafe: () => true,
      async execute(_args, exec) { if (!exec.agent) throw new Error('collab_status requires a live calling agent'); const view = await host.snapshot(exec.agent.id); const coverage = cardCoverage(exec.agent.session); return [snapshotText(view), taskStatusText(view), coverage ? `本人卡覆盖：${coverage.needsUpdate || host.taskReviewPending(exec.agent.id) ? 'needs-update' : 'reviewed'}；coveredThrough=${coverage.covered?.throughSeq ?? '未记录'}` : ''].filter(Boolean).join('\n') },
      presentCall: () => ({ card: 'generic', title: 'Collaboration status' }),
    })), 'hypo-collab: read-only tree tool')
    scope.effect(() => scope.tools.register(defineTool({
      name: 'collab_update_task', description: 'Update the task card you own. Read collab_status for the current revision and digest. The tool preserves the Markdown body.',
      parameters: {
        expectedRevision: { type: 'integer', required: true, description: 'Revision last observed for your task card.' },
        expectedDigest: { type: 'string', required: true, description: 'Digest from the same card read as expectedRevision.' },
        patch: { type: 'object', additionalProperties: true, required: true,
          description: 'Supply replacement values and keep existing item IDs. goal and next take strings. acceptance takes string[]. '
            + 'status accepts pending, in_progress, blocked, completed, or failed. artifacts takes {label: string, path?: string}[]. '
            + 'subtasks takes {id: string, title?: string, childId?: string, status, dependsOn?: string[]}[]. '
            + 'Use string fields in confirmed {id,text,sourceMessageId}[], openIssues and nonNegotiables {id,text}[], rejected {id,option,reason}[], and baseline {text,evidence?}.' },
        reviewedThrough: { type: 'boolean', description: 'Set true to record a review through the current work; use an empty patch when the card needs no changes.' },
        requestId: { type: 'string', required: true, description: 'Unique ID for this change. Reuse it with the same inputs if the file was written but its snapshot is pending.' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        if (!exec.agent) throw new Error('collab_update_task requires a live calling agent')
        return JSON.stringify(await host.updateTask(exec.agent, { expectedRevision: args.expectedRevision, expectedDigest: args.expectedDigest, patch: object(args.patch), requestId: args.requestId, reviewedThrough: args.reviewedThrough, sourceCallId: exec.callId }, exec.signal))
      },
      presentCall: () => ({ card: 'generic', title: 'Update task card' }),
    })), 'hypo-collab: task owner update tool')
  })
}
