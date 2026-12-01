/** Package-private manager state used to place deterministic lifecycle races. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentResult } from '../src/types.ts'
import { ActivationPool, type LocalActivation } from '../src/activation.ts'
import { AssistantOutputFold } from '../src/assistant-output.ts'
import type SubagentManager from '../src/manager.ts'

/** Return the service's bound subagent manager. */
export function subagentManager(ctx: Context): SubagentManager {
  const manager = ctx.subagents['manager']
  if (manager === undefined) throw new Error('expected a bound subagent manager')
  return manager
}

/** Read private lifecycle state for deterministic race placement. */
export function managerState(ctx: Context) {
  const manager = subagentManager(ctx)
  return {
    resident: manager['resident'],
    locks: manager['locks'],
    ownerCtx: manager['ownerCtx'],
  }
}

/** Remove only the map entry, leaving its Agent live for collision coverage. */
export function dropActivation(ctx: Context, childId: SessionId): void {
  managerState(ctx).resident.delete(childId)
}

/** Register an idle fixture Activation without starting a model turn. */
export function bindSubagentActivation(
  ctx: Context, child: Agent, root: Agent, ancestors: readonly SessionId[] = [root.id],
): void {
  const resident = managerState(ctx).resident
  const result = Promise.withResolvers<SubagentResult>()
  void result.promise.catch(() => undefined)
  const activation: LocalActivation = {
    kind: 'local',
    childId: child.id,
    pool: new ActivationPool(),
    parent: ctx.agents.get(ancestors.at(-1) ?? root.id) ?? root,
    ancestry: new WeakSet([child, root, ...ancestors.flatMap(id => {
      const agent = ctx.agents.get(id)
      return agent === undefined ? [] : [agent]
    })]),
    ownedChildren: new Set(),
    observer: { start() {}, settle() {} },
    outputStart: SessionLogOffset(child.session.seq),
    path: undefined,
    releaseSlot() {},
    handle: { agent: child, async dispose() {} },
    output: new AssistantOutputFold(),
    work: undefined,
    outputFailure: undefined,
    workFailure: undefined,
    structured: undefined,
    failureAt: undefined,
    poke: Promise.withResolvers(),
    delivery: 'caller',
    result,
    closing: undefined,
    announced: false,
  }
  resident.set(child.id, activation)
  child.ctx.effect(() => () => {
    if (resident.get(child.id) === activation) resident.delete(child.id)
  }, 'fixture: managed Activation')
}
