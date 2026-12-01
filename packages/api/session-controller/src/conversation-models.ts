/** Session-owned model selection, revisioned route locks and dispatch checks. */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ConversationRoute, ConversationRouteGuard } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId, type LlmRuntime } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ConversationConstraintAnchor, ConversationConstraintPolicy, ConversationConstraintRecord,
  ConversationConstraintsView, ConversationLock, ConversationRouteCandidate, ModelSelection, SessionModelIntent, SessionModelSelectionView,
  SessionSelectModelRequest, SessionSelectModelValue, SessionSetConversationConstraintsRequest,
} from './types.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Required route locks and their anchors. */
    'model/conversation-constraints': ConversationConstraintRecord
  }
}

const OPEN: ConversationConstraintPolicy = Object.freeze({ lockProvider: false, lockModel: false, allowDifferentSummaryModel: true })
const APPLY = 'next-request' as const
const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const intentDigest = (s: SessionModelIntent): string => digestOf([s.provider, s.model, s.reasoningEffort, s.explicitProvider, s.modelId])

interface NodeState {
  readonly header: SessionHeader
  readonly children: readonly SessionId[]
  readonly externalRoutes: ReadonlyMap<SessionId, ConversationRoute>
  readonly selectionRevision: number
  readonly next: SessionModelIntent | null
  readonly lastUsed: ModelSelection | null
  readonly creationRoute?: ConversationRoute
  readonly constraint?: SessionEvent<'model/conversation-constraints'>
  readonly selection?: SessionEvent<'model/selection'>
  readonly own: readonly SessionEvent[]
}

function selectFields(input: SessionModelIntent): SessionModelIntent {
  const { provider, model, reasoningEffort, explicitProvider, modelId } = input
  return {
    provider, model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...explicitProvider === undefined ? {} : { explicitProvider },
    ...modelId === undefined ? {} : { modelId },
  }
}

function nodeOf(inspection: Pick<SessionObservation, 'header' | 'events' | 'inheritedEventCount'>): NodeState {
  const { events, header, inheritedEventCount } = inspection
  const own = events.slice(inheritedEventCount)
  const selection = own.findLast(event => event.type === 'model/selection')
  const requestEvents = header.origin === 'subagent' ? own : events
  const last = requestEvents.findLast(event => event.type === 'request/header')?.data.header.config
  const lastUsed = last === undefined ? null : selectFields(last)
  const child = own.find(event => event.type === 'subagent/descriptor')?.data
  const creationRoute = child?.mode === 'continuable' && child.agentProvider && child.agentModel
    ? {
      provider: child.agentProvider,
      model: child.agentModel,
      ...child.agentReasoningEffort === undefined ? {} : { reasoningEffort: child.agentReasoningEffort },
    }
    : undefined
  const constraint = own.findLast(event => event.type === 'model/conversation-constraints')
  if (constraint !== undefined) {
    const { local, anchorsByAxis } = constraint.data
    if (!local || typeof local.lockProvider !== 'boolean' || typeof local.lockModel !== 'boolean'
      || typeof local.allowDifferentSummaryModel !== 'boolean' || local.lockProvider && typeof local.allowModelChangeWithinProvider !== 'boolean'
      || !Array.isArray(anchorsByAxis)) {
      throw new RemoteError('session/constraints-unavailable', 'Stored conversation constraints are invalid.', { sessionId: header.id })
    }
  }
  const externalRoutes = new Map<SessionId, ConversationRoute>()
  for (const event of own) {
    if (event.type !== 'subagent/external-turn') continue
    const { childId, provider, selection } = event.data.descriptor
    const id = SessionId(childId)
    if (selection !== undefined && !externalRoutes.has(id)) externalRoutes.set(id, { provider, model: selection.model })
  }
  return {
    header, own, externalRoutes, children: [...new Set(own.flatMap(event => event.type === 'subagent/catalog' && event.data.mode !== 'external' ? [event.data.childId] : []))],
    selectionRevision: selection === undefined ? 0 : selection.seq + 1,
    next: selection !== undefined ? selectFields(selection.data) : lastUsed ?? creationRoute ?? null,
    lastUsed,
    ...selection === undefined ? {} : { selection },
    ...constraint === undefined ? {} : { constraint },
    ...creationRoute === undefined ? {} : { creationRoute },
  }
}

function targetOf(nodes: readonly NodeState[]): NodeState {
  const target = nodes[0]
  if (target === undefined) throw new Error('Conversation route policy requires a target Session.')
  return target
}

/** Serializes selection and lock transactions and projects durable policy through verified Session ancestry. */
export class ConversationModels implements ConversationRouteGuard {
  private readonly tails = new Map<SessionId, Promise<unknown>>()
  private readonly snapshots = new WeakMap<Session, { seq: number; state: NodeState }>()
  private readonly uncertain = new WeakMap<Session, { kind: 'selection' | 'constraints'; requestId?: string; digest: string }>()

  constructor(
    private readonly ctx: Context,
  ) {}

  private async exclusive<T>(id: SessionId, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    const root = await this.rootId(id, signal)
    const operation = (this.tails.get(root) ?? Promise.resolve()).then(fn)
    const tail = operation.catch(() => undefined)
    this.tails.set(root, tail)
    try { return await operation }
    finally { if (this.tails.get(root) === tail) this.tails.delete(root) }
  }

  private async rootId(id: SessionId, signal?: AbortSignal): Promise<SessionId> {
    const seen = new Set<SessionId>()
    let cursor = id
    for (;;) {
      signal?.throwIfAborted()
      if (seen.has(cursor)) throw new RemoteError('session/constraints-unavailable', 'Session ancestry is cyclic.', { sessionId: id })
      seen.add(cursor)
      let header: SessionHeader
      try { header = this.ctx.sessions.get(cursor)?.header ?? (await this.node(cursor, signal)).header }
      catch (error: unknown) {
        signal?.throwIfAborted()
        if (cursor === id) throw error
        throw new RemoteError('session/constraints-unavailable', 'Could not read the parent Session constraints.', { sessionId: id })
      }
      if (header.origin !== 'subagent') return cursor
      if (header.parentSession === undefined) throw new RemoteError('session/constraints-unavailable', 'Subagent has no verified parent.', { sessionId: id })
      cursor = header.parentSession
    }
  }

  private async node(id: SessionId, signal?: AbortSignal): Promise<NodeState> {
    const live = this.ctx.sessions.get(id)
    if (live === undefined) {
      using observation = await this.ctx.sessionQuery.observeSession(id, {
        projectionMode: 'none', ...(signal === undefined ? {} : { signal }),
      })
      return nodeOf(observation)
    }
    const seq = live.seq
    const current = this.snapshots.get(live)
    if (current?.seq === seq) return current.state
    const state = nodeOf({ header: live.header, inheritedEventCount: live.inheritedEventCount, events: live.snapshotEvents() })
    this.snapshots.set(live, { seq, state })
    return state
  }

  private canonical<T extends ConversationRoute>(route: T): T {
    const provider = this.canonicalSource(route.provider)
    return provider === route.provider ? route : { ...route, provider }
  }

  /** Canonical id for a lock anchor's source; an `llm` service without `canonicalProvider` keeps the anchored id. */
  private canonicalSource(provider: string): string {
    const llm: Partial<Pick<LlmRuntime, 'canonicalProvider'>> = this.ctx.llm
    return llm.canonicalProvider?.(provider) ?? provider
  }

  private identity(route: ConversationRoute): { sourceId: string; modelId: string } {
    route = this.canonical(route)
    return this.ctx.get('conversationRouteIdentity')?.identify(route) ?? { sourceId: route.provider, modelId: route.model }
  }

  private async lineage(id: SessionId, signal?: AbortSignal): Promise<NodeState[]> {
    const result: NodeState[] = []
    const seen = new Set<SessionId>()
    let next: SessionId | undefined = id
    while (next !== undefined) {
      signal?.throwIfAborted()
      const live = this.ctx.sessions.get(next)
      if (live && this.uncertain.has(live)) throw new RemoteError('session/persistence-uncertain', 'Retry the original selection or lock write before dispatching.', { sessionId: next })
      if (seen.has(next)) throw new RemoteError('session/constraints-unavailable', 'Session ancestry is cyclic.', { sessionId: id })
      seen.add(next)
      let node: NodeState
      try { node = await this.node(next, signal) }
      catch (error: unknown) {
        signal?.throwIfAborted()
        if (result.length === 0) throw error
        throw new RemoteError('session/constraints-unavailable', 'Could not read the parent Session constraints.', { sessionId: id })
      }
      result.push(node)
      next = node.header.origin === 'subagent' ? node.header.parentSession : undefined
      if (node.header.origin === 'subagent' && next === undefined) throw new RemoteError('session/constraints-unavailable', 'Subagent has no verified parent.', { sessionId: id })
    }
    return result
  }

  private configured(node: NodeState): SessionModelIntent | null {
    if (node.next !== null) return node.next
    const live = this.ctx.agents.get(node.header.id)?.options
    if (live?.provider && live.model) {
      return selectFields({
        provider: live.provider,
        model: live.model,
        ...live.reasoningEffort === undefined ? {} : { reasoningEffort: live.reasoningEffort },
      })
    }
    if (node.header.origin === 'subagent') return null
    const defaults = this.ctx.agentDefaultModel.currentSelection()
    return defaults.provider && defaults.model ? selectFields(defaults) : null
  }

  private projection(nodes: readonly NodeState[]): ConversationConstraintsView {
    const target = targetOf(nodes)
    const id = target.header.id
    const locks: ConversationLock[] = []
    for (const node of nodes) {
      const data = node.constraint?.data
      if (data === undefined) continue
      const { local } = data
      const inherited = node.header.id !== id
      const from = inherited ? { inheritedFromSessionId: node.header.id } : {}
      const reasonCode = inherited ? 'inherited' as const : 'local' as const
      const frozen = data.anchorsByAxis.find(anchor => anchor.sessionId === id)
        ?? target.constraint?.data.inheritedAnchors?.find(anchor =>
          anchor.ownerId === node.header.id && anchor.ownerLockSeq === node.constraint?.seq)
      // Children created after this policy use their immutable creation route, not a later selection.
      const anchor = frozen ?? (inherited && target.creationRoute ? this.identity(target.creationRoute) : undefined)
      if ((local.lockProvider || local.lockModel) && anchor === undefined) throw new RemoteError('session/constraints-unavailable', 'No verified route anchor exists for this locked Session.', { sessionId: id })
      if (local.lockProvider && anchor !== undefined) {
        locks.push({ axis: 'provider', reasonCode, ...from, fixedSourceId: this.canonicalSource(anchor.sourceId), allowModelChangeWithinProvider: local.allowModelChangeWithinProvider === true })
        if (local.allowModelChangeWithinProvider !== true) {
          locks.push({ axis: 'model', reasonCode: 'impliedByProvider', ...from, fixedModelId: frozen?.impliedModelId ?? anchor.modelId })
        }
      }
      if (local.lockModel && anchor !== undefined) locks.push({ axis: 'model', reasonCode, ...from, fixedModelId: anchor.modelId })
      if (!local.allowDifferentSummaryModel) locks.push({ axis: 'summaryModel', reasonCode, ...from })
    }
    const providers = locks.filter(lock => lock.axis === 'provider')
    const canChangeProvider = providers.length === 0
    const canChangeModel = !locks.some(lock => lock.axis === 'model')
    const auto = this.ctx.get('conversationRouteIdentity')?.automaticPolicy?.({ id, ownEvents: () => target.own })
    return {
      sessionId: id,
      revision: digestOf([id, target.selectionRevision, nodes.map(node => [node.header.id, node.constraint?.seq])]),
      local: target.constraint?.data.local ?? OPEN,
      effective: { allowChannelFallback: canChangeProvider && auto?.allowChannelFallback !== false, allowFallback: canChangeModel && auto?.allowFallback !== false, allowDifferentSummaryModel: !locks.some(lock => lock.axis === 'summaryModel'),
        ...canChangeProvider ? {} : {
          allowModelChangeWithinProvider: providers.every(lock => lock.allowModelChangeWithinProvider === true),
        },
      },
      locks, canChangeModel, canChangeProvider,
      ...canChangeModel && canChangeProvider ? {} : { changeDisabledReason: 'locked' as const },
      applyBoundary: APPLY,
    }
  }

  private selectionView(nodes: readonly NodeState[]): SessionModelSelectionView {
    const target = targetOf(nodes)
    const last = target.lastUsed
    const selected = target.selection?.data
    const pendingActivation = selected !== undefined && (last === null
      || this.ctx.llm.canonicalProvider(selected.provider) !== this.ctx.llm.canonicalProvider(last.provider)
      || selected.model !== last.model || selected.reasoningEffort !== last.reasoningEffort)
    const configured = this.configured(target)
    return { sessionId: target.header.id, selectionRevision: target.selectionRevision, constraintRevision: this.projection(nodes).revision,
      selection: { next: configured && this.canonical(configured), lastUsed: last }, pendingActivation, applyBoundary: APPLY }
  }

  /** Read a writable conversation's current lock projection without resuming it. */
  readConstraints(id: SessionId, signal?: AbortSignal, candidates?: readonly ConversationRoute[]): Promise<ConversationConstraintsView> {
    return this.exclusive(id, signal, async () => {
      const chain = await this.lineage(id, signal)
      const state = this.projection(chain)
      if (candidates === undefined) return state
      const activeProviders = new Set(this.ctx.llm.listProviders().map(provider => provider.id))
      const rows: ConversationRouteCandidate[] = candidates.map(({ provider, model }) => {
        const route = { provider, model }
        if (!activeProviders.has(this.ctx.llm.canonicalProvider(provider))) return { ...route, available: false, reasonCode: 'route-unavailable' }
        try {
          this.assertRoute(chain, route, 'inference', state)
          return { ...route, available: true }
        } catch (error: unknown) {
          if (error instanceof RemoteError && error.code === 'session/route-locked' && 'lock' in error.details) {
            return { ...route, available: false, reasonCode: 'locked', lock: error.details.lock }
          }
          if (error instanceof RemoteError && error.code === 'session/model-unavailable') {
            return { ...route, available: false, reasonCode: 'route-unavailable' }
          }
          throw error
        }
      })
      return { ...state, candidates: rows }
    })
  }

  /** Read committed next intent and last used route without changing either. */
  readSelection(id: SessionId, signal?: AbortSignal): Promise<SessionModelSelectionView> {
    return this.exclusive(id, signal, async () => this.selectionView(await this.lineage(id, signal)))
  }

  private assertRoute(
    nodes: readonly NodeState[], route: ConversationRoute, purpose: 'inference' | 'compaction', state = this.projection(nodes),
  ): void {
    route = this.canonical(route)
    if (this.ctx.get('conversationRouteIdentity')?.enabled(route) === false) throw new RemoteError('session/model-unavailable', 'Selected route is disabled or withdrawn.', { ...route })
    const identity = this.identity(route)
    for (const lock of state.locks) {
      if (lock.axis === 'provider' && lock.fixedSourceId !== identity.sourceId
        || lock.axis === 'model' && purpose === 'inference' && lock.fixedModelId !== identity.modelId) {
        throw new RemoteError('session/route-locked', 'The route is outside the conversation locks.', { lock })
      }
      if (lock.axis === 'summaryModel' && purpose === 'compaction') {
        const current = this.configured(targetOf(nodes))
        if (!current || this.identity(current).modelId !== identity.modelId) {
          throw new RemoteError('session/route-locked', 'Summarization must use the conversation’s canonical model.', { lock })
        }
      }
    }
  }

  /** Check the current locks for one candidate without changing any selection. */
  validate(id: SessionId, route: ConversationRoute, purpose: 'inference' | 'compaction', signal?: AbortSignal): Promise<void> {
    return this.exclusive(id, signal, async () => this.assertRoute(await this.lineage(id, signal), route, purpose))
  }

  /** Pin a newly created child's route under the current ancestor lock records before its first prompt. */
  pinInheritedTarget(id: SessionId, signal: AbortSignal): Promise<void> {
    return this.exclusive(id, signal, async () => {
      const chain = await this.lineage(id, signal)
      const target = targetOf(chain)
      const anchored = chain.slice(1).filter(node => node.constraint?.data.local.lockProvider || node.constraint?.data.local.lockModel)
      if (anchored.length === 0) return
      const next = this.configured(target)
      const session = this.ctx.sessions.get(id)
      if (!next || !session) throw new RemoteError('session/no-route-to-lock', 'No verified child route can inherit the lock.', { sessionId: id })
      this.assertRoute(chain.slice(1), next, 'inference')
      const identity = this.identity(next)
      const retained = target.constraint?.data
      const inheritedAnchors = anchored.flatMap(node => node.constraint === undefined ? [] : [{
        sessionId: id, ownerId: node.header.id, ownerLockSeq: node.constraint.seq, selectionRevision: target.selectionRevision, ...identity,
      }])
      const hash = digestOf(inheritedAnchors)
      if (retained?.intentDigest === hash) return
      const requestId = `inherited:${hash}`
      this.uncertain.set(session, { kind: 'constraints', requestId, digest: hash })
      try {
        session.append('model/conversation-constraints', { local: retained?.local ?? OPEN, anchorsByAxis: retained?.anchorsByAxis ?? [], inheritedAnchors,
          requestId, intentDigest: hash, updatedAt: Date.now(),
        })
      } catch (error: unknown) { this.uncertain.delete(session); throw error }
      await this.flush(session)
    })
  }

  /** Enforce the real external child's inherited locks before submitting an additional remote prompt. */
  validateExternal(parentId: SessionId, childId: SessionId, route: ConversationRoute | undefined, signal: AbortSignal): Promise<void> {
    return this.exclusive(parentId, signal, async () => {
      const chain = await this.lineage(parentId, signal)
      if (route === undefined) {
        if (chain.some(node => node.constraint?.data.local.lockProvider || node.constraint?.data.local.lockModel)) {
          throw new RemoteError('session/constraints-unavailable', 'No verified route is stored for this external child.', { sessionId: childId })
        }
        return
      }
      this.assertRoute([this.external(childId, targetOf(chain), route), ...chain], route, 'inference')
    })
  }

  private external(childId: SessionId, owner: NodeState, route: ConversationRoute): NodeState {
    return { header: { ...owner.header, id: childId, origin: 'subagent', parentSession: owner.header.id }, own: [], children: [], externalRoutes: new Map(),
      selectionRevision: 0, next: route, lastUsed: null, creationRoute: route,
    }
  }

  private async flush(session: Session): Promise<void> {
    try {
      if (!await this.ctx.sessions.flush(session) && this.ctx.get('sessionPersistence') !== undefined) {
        throw new Error('no Session writer acknowledged the checkpoint')
      }
    } catch (error: unknown) {
      this.ctx.logger.warn(`session-controller: route settings for ${session.id} could not be checkpointed: ${String(error)}`)
      throw new RemoteError('session/persistence-uncertain', 'Selection storage could not be confirmed. Retry with the original request ID.', { sessionId: session.id })
    }
    this.uncertain.delete(session)
  }

  private assertRetry(session: Session, kind: 'selection' | 'constraints', requestId: string | undefined, digest: string): void {
    const pending = this.uncertain.get(session)
    if (pending === undefined) return
    if (pending.kind !== kind || pending.requestId !== requestId || pending.digest !== digest) {
      throw new RemoteError('session/persistence-uncertain', 'Retry the original selection or lock write before changing policy.', { sessionId: session.id })
    }
  }

  private async resolveIntent(
    chain: readonly NodeState[], intent: SessionModelIntent, preflight: (intent: SessionModelIntent) => Promise<void>, signal?: AbortSignal,
  ): Promise<SessionModelIntent> {
    intent = this.canonical(intent)
    const directory = this.ctx.get('conversationRouteIdentity')
    const mapped = directory?.identify(intent)
    const identity = mapped ?? this.identity(intent)
    const canonical = intent.modelId ?? identity.modelId
    if (intent.modelId !== undefined && identity.modelId !== canonical) {
      throw new RemoteError('session/model-unavailable', 'Canonical model does not match the selected exact route.', {
        provider: intent.provider, model: intent.model,
      })
    }
    const byModel = intent.explicitProvider === false && directory !== undefined
    const mirrored = byModel ? directory.nativeCandidates(canonical) : []
    const candidates = mirrored.length ? mirrored : [intent]
    let refusal: unknown
    for (const candidate of candidates) {
      signal?.throwIfAborted()
      try {
        this.assertRoute(chain, candidate, 'inference')
        await preflight(candidate)
        const normalized = await this.ctx.llm.resolveCallConfig({ provider: candidate.provider, model: candidate.model,
          ...intent.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(intent.reasoningEffort) },
        }, signal)
        signal?.throwIfAborted()
        this.assertRoute(chain, normalized, 'inference')
        if (this.identity(normalized).modelId !== canonical) {
          throw new RemoteError('session/model-unavailable', 'Canonical model changed during selection. Reload the directory.', {
            provider: candidate.provider, model: candidate.model,
          })
        }
        return selectFields({
          ...intent, provider: normalized.provider, model: normalized.model,
          ...(mapped === undefined ? {} : { modelId: canonical }),
        })
      } catch (error: unknown) {
        signal?.throwIfAborted()
        if (!byModel || !(error instanceof RemoteError && (error.code === 'session/route-locked' || error.code === 'session/model-unavailable'))) throw error
        refusal ??= error
      }
    }
    throw refusal
  }

  /** Commit a normalized selection and its route intent in one Session event. */
  select(
    agent: Agent, request: SessionSelectModelRequest, preflight: (intent: SessionModelIntent) => Promise<void>, signal?: AbortSignal,
  ): Promise<SessionSelectModelValue> {
    return this.exclusive(agent.id, signal, async () => {
      const intent = selectFields(request.selection ?? request)
      const { requestId } = request
      const intentHash = intentDigest(intent)
      const session = agent.session
      this.assertRetry(session, 'selection', requestId, intentHash)
      const own = (await this.node(session.id, signal)).own
      const previous = requestId === undefined ? undefined : own.findLast(event => event.type === 'model/selection' && event.data.requestId === requestId)
      if (previous?.type === 'model/selection' || this.uncertain.has(session)) {
        const saved = previous?.type === 'model/selection' ? previous : own.findLast(event => event.type === 'model/selection')
        if (saved?.data.intentDigest !== intentHash) throw new RemoteError('session/request-id-conflict', 'This request ID was used for a different selection.', { sessionId: session.id })
        if (this.uncertain.has(session)) {
          await this.flush(session)
        }
        return { selected: selectFields(saved.data), ...this.selectionView(await this.lineage(session.id, signal)) }
      }
      const chain = await this.lineage(session.id, signal)
      const current = this.selectionView(chain)
      if (request.ifSelectionRevision !== undefined && request.ifSelectionRevision !== current.selectionRevision
        || request.ifConstraintRevision !== undefined && request.ifConstraintRevision !== current.constraintRevision) {
        throw new RemoteError('session/selection-conflict', 'Selection or conversation locks changed. Read back before retrying.', { ...current, constraints: this.projection(chain) })
      }
      const selected = await this.resolveIntent(chain, intent, preflight, signal)
      this.uncertain.set(session, { kind: 'selection', ...requestId === undefined ? {} : { requestId }, digest: intentHash })
      try {
        const { reasoningEffort, ...route } = selected
        session.append('model/selection', {
          ...route, ...(reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) }),
          ...(requestId === undefined ? {} : { requestId }), intentDigest: intentHash,
        })
      }
      catch (error: unknown) { this.uncertain.delete(session); throw error }
      await this.flush(session)
      return { selected, ...this.selectionView(await this.lineage(session.id)) }
    })
  }

  private async descendants(root: NodeState, signal?: AbortSignal): Promise<NodeState[]> {
    const nodes = [root]
    const seen = new Set<SessionId>([root.header.id])
    for (const node of nodes) for (const id of node.children) {
      if (seen.has(id)) continue
      const child = await this.node(id, signal)
      if (child.header.origin !== 'subagent' || child.header.parentSession !== node.header.id) {
        throw new RemoteError('session/constraints-unavailable', 'Could not verify a child Session’s route ancestry.', { sessionId: id })
      }
      seen.add(id)
      nodes.push(child)
    }
    return [...nodes, ...nodes.flatMap(node => [...node.externalRoutes].map(([id, route]) => this.external(id, node, route)))]
  }

  /** Save all affected route anchors in the target Session's single lock transaction. */
  set(agent: Agent, request: SessionSetConversationConstraintsRequest, signal?: AbortSignal): Promise<ConversationConstraintsView> {
    return this.exclusive(agent.id, signal, async () => {
      const { patch, requestId } = request
      const hash = digestOf([patch.lockProvider, patch.allowModelChangeWithinProvider, patch.lockModel, patch.allowDifferentSummaryModel])
      const session = agent.session
      this.assertRetry(session, 'constraints', requestId, hash)
      const prior = (await this.node(session.id, signal)).own.findLast(event => event.type === 'model/conversation-constraints' && event.data.requestId === requestId)
      if (prior?.type === 'model/conversation-constraints') {
        if (prior.data.intentDigest !== hash) throw new RemoteError('session/request-id-conflict', 'This request ID was used for a different lock edit.', { sessionId: session.id })
        if (this.uncertain.has(session)) await this.flush(session)
        return this.projection(await this.lineage(session.id))
      }
      const chain = await this.lineage(session.id, signal)
      const target = targetOf(chain)
      const state = this.projection(chain)
      if (request.ifRevision !== state.revision
        || request.ifSelectionRevision !== undefined && request.ifSelectionRevision !== target.selectionRevision) {
        throw new RemoteError('session/constraints-conflict', 'Selection or conversation locks changed. Read back before retrying.', { ...state, selection: this.selectionView(chain) })
      }
      const local = { ...state.local, ...patch }
      if (!local.allowDifferentSummaryModel && state.local.allowDifferentSummaryModel && this.configured(target) === null) {
        throw new RemoteError('session/no-route-to-lock', 'No verified selection is available to lock.', { sessionId: session.id })
      }
      if (local.lockProvider && !state.local.lockProvider && patch.allowModelChangeWithinProvider === undefined) {
        throw new RemoteError('session/provider-lock-choice-required', 'Choose whether to allow model changes within the locked provider.', { ...state })
      }
      const anchorsByAxis: ConversationConstraintAnchor[] = []
      if (local.lockProvider || local.lockModel) for (const node of await this.descendants(target, signal)) {
        const existing = target.constraint?.data.anchorsByAxis.find(anchor => anchor.sessionId === node.header.id)
        const next = this.configured(node)
        if (next === null) throw new RemoteError('session/no-route-to-lock', 'No verified selection is available to lock.', { sessionId: node.header.id })
        const identity = this.identity(next)
        const wasProviderModelLocked = state.local.lockProvider && state.local.allowModelChangeWithinProvider === false
        const frozen = local.lockProvider && local.allowModelChangeWithinProvider === false
          ? (wasProviderModelLocked ? existing?.impliedModelId : undefined) ?? identity.modelId
          : undefined
        anchorsByAxis.push({ sessionId: node.header.id, selectionRevision: node.selectionRevision,
          sourceId: local.lockProvider && state.local.lockProvider ? existing?.sourceId ?? identity.sourceId : identity.sourceId,
          modelId: local.lockModel && state.local.lockModel ? existing?.modelId ?? identity.modelId : identity.modelId,
          ...frozen === undefined ? {} : { impliedModelId: frozen },
        })
      }
      const inheritedAnchors = target.constraint?.data.inheritedAnchors
      const record: ConversationConstraintRecord = { local, anchorsByAxis, requestId, intentDigest: hash, updatedAt: Date.now(),
        ...inheritedAnchors === undefined ? {} : { inheritedAnchors },
      }
      signal?.throwIfAborted()
      this.uncertain.set(session, { kind: 'constraints', requestId, digest: hash })
      try { session.append('model/conversation-constraints', record) }
      catch (error: unknown) { this.uncertain.delete(session); throw error }
      await this.flush(session)
      return this.projection(await this.lineage(session.id))
    })
  }
}
