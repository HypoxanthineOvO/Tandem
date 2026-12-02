import { useAgentRuntime, withLiveRoutes } from './use-agent-runtime.ts'
/**
 * Tasks page (task management): the FULL agent topology of the current
 * tree's main session, rendered in the user-approved postmodern style as a
 * workflow GRAPH canvas (default) or the classic indentation TREE — one
 * unified model (tasks-model.ts) feeds both, so the fold state and the
 * bottom-right view toggle never diverge.
 *
 * Beyond the topology this page now folds in:
 * - WORKFLOW RUNS: the host folds `tool-workflow/*` session events of the
 *   whole tree (workflows.list); a run hangs under its origin agent with its
 *   member agents re-parented below it and phase frames behind them;
 * - AGENT TEAMS (experimental host layer): when the root leads a team, its
 *   `agentTeam` Session projection feeds the always-visible team strip and
 *   enriches the matching nodes; the projection is absent without the layer,
 *   so the whole surface hides itself with no banner and no polling;
 * - BACKGROUND JOBS: a bottom drawer replaces the old in-page section and
 *   auto-collapses once the tree has many agents; job output opens as a
 *   persistent floating window (the host's own client jobs service — never
 *   the model's cursor).
 *
 * Node click jumps straight into the transcript (root → main session); the
 * ⓘ button opens the detail popover. Completed leaf agents fold into one
 * aggregate node per GROUP (finished work / waiting members); clicking an
 * aggregate reveals THAT group, while the control cluster's switch keeps the
 * page-level expand/collapse.
 *
 * The shell itself is the page's own module stylesheet plus host primitives:
 * the header's refresh and the failure banner's retry are host `Button`s, the
 * descendant count is mono micro-type, and the canvas / tree / board / drawer
 * own their own chrome.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSyncExternalStore } from 'react'
import {
  Button, IconRefreshOutlineRegular, SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  Context,
  SidebarClientJobsService,
  SidebarObservedJob,
  SidebarSessionList,
  SidebarSubagentAddress,
} from '../context-types.ts'
import {
  countSubagentDescendants,
  isSideThreadSummary,
  rootAncestor,
} from './subagent-detect.ts'
import { subagentCatalogs } from './subagent-catalog.ts'
import { sessionMetrics } from './session-metrics.ts'
import { hasTranscriptAside, openTranscriptAside } from './subagent-chat.ts'
import { teamMembersOf, teamProjectionOf } from './team-projection.ts'
import { treeSessionIds } from './subagent-lineage.ts'
import { orderJobs, type TreeJob } from './subagent-jobs.ts'
import { useSubagentLive, useWorkflowRuns } from './collab/native-feeds.ts'
import {
  clientJobs, collectRows, useJobObservation, useJobWatchers, useJobsSnapshot,
} from './jobs-client.ts'
import { t } from './locales.ts'
import { diagnosticAddressOf } from './context-diagnostics-ui.tsx'
import type { ContextDiagnosticTarget } from './context-diagnostics.ts'
import { buildTasksModel, countRunningDescendants, type TasksAgentNode, type TasksWorkflowNode } from './tasks-model.ts'
import { CollabPanel } from './collab/CollabPanel.tsx'
import { nodeRouteAccess } from './collab/node-route.ts'
import { useCollabPreferences } from './collab/preferences.tsx'
import { collabService, useCollabSnapshot, useHostCollab, usePageVisible } from './collab/collab-source.ts'
import { deriveTreeRead, storePanelRead, useStoreSnapshot, useTreeBinding } from './collab/tree-read.ts'
import { nativeCollabSnapshot } from './collab/native-adapter.ts'
import { nativeCollabActions } from './collab/native-actions.ts'
import { collabCounts, hostOutcomes, openQuestions } from './collab/collab-model.ts'
import type { CollabNode } from './collab/collab-snapshot.ts'
import collabCss from './collab/collab.module.css'
import { JobsDrawer, JobOutputWindow } from './JobsDrawer.tsx'
import { AnchoredPopover } from './AnchoredPopover.tsx'
import { AgentNodePopover, WorkflowNodePopover } from './TasksPopovers.tsx'
import { TeamBoard } from './TeamBoard.tsx'
import { TaskWindow } from './TaskWindow.tsx'
import type { SidebarStore } from './state.ts'
import legacy from './SubagentView.module.css'

/**
 * The workspace face's "show this conversation" verb. DSH moved child and
 * session navigation off `ISessions` onto the service that owns the
 * main-view selection, so the mirror is declared here rather than widened in
 * `context-types.ts` (the optional old names stay as the fallback).
 */
interface ConversationNavigation {
  openSession?(target: SidebarSubagentAddress | string): void
}

/** The per-parent catalog refresh across the two DSH generations. */
interface CatalogRefreshFace {
  refreshProjections?(sessionId: string): Promise<void>
  refreshSubagents?(sessionId: string): Promise<void>
}

/**
 * The tree's background jobs, read through the HOST's client jobs service
 * (`ctx.jobs` — see jobs-client.ts). Watching is per session and only while
 * the page is on screen; a deployment without the service renders no jobs
 * surface at all. Only Main, the session on screen, running sessions and
 * sessions whose roster already carried a job are watched, so a large settled
 * tree does not open one roster stream per child.
 */
function useTreeJobs(
  ctx: Context,
  byId: SidebarSessionList['byId'],
  rootId: string | undefined,
  currentId: string,
  active: boolean,
): {
  rows: TreeJob[]
  jobs: SidebarClientJobsService | undefined
  /** The observed output per job id (the panel picks its own entry). */
  observed: Readonly<Record<string, SidebarObservedJob | undefined>>
} {
  const jobs = useMemo(() => clientJobs(ctx), [ctx])
  const snapshot = useJobsSnapshot(jobs)
  const treeIds = useMemo(
    () => (rootId === undefined ? [] : [...treeSessionIds(byId, rootId)]),
    [byId, rootId],
  )
  const watchIds = useMemo(
    () => treeIds.filter(id => id === rootId || id === currentId || byId[id]?.running === true || (snapshot.rows[id]?.length ?? 0) > 0),
    [treeIds, rootId, currentId, byId, snapshot.rows],
  )
  useJobWatchers(jobs, watchIds, active)
  const rows = useMemo(
    () => (rootId === undefined ? [] : orderJobs(collectRows(snapshot, byId, new Set(treeIds)))),
    [snapshot, byId, rootId, treeIds],
  )
  return { rows, jobs, observed: snapshot.observed }
}

/** The open popover of the page (one at a time, anchored). */
type PagePopover =
  | { kind: 'node'; nodeId: string; anchor: HTMLElement }
  | { kind: 'workflow'; nodeId: string; anchor: HTMLElement }
  | { kind: 'job'; jobId: string; anchor: HTMLElement }
  /** The shared task window; taskId undefined = create mode. */
  | { kind: 'task'; taskId: string | undefined; anchor: HTMLElement }

/**
 * The sidebar's Tasks page.
 * @param props - current session id, visibility, the client context, the
 *   shared store (the prefs drive the default view mode), and the optional
 *   jump-notify hook fired right before `openSubagent`.
 */
export function SubagentView(props: {
  sessionId: string
  active: boolean
  ctx: Context
  store?: SidebarStore
  onOpenChild?: (address: SidebarSubagentAddress) => void
  /**
   * The page's first view: `collab` (default) is the collaboration tree;
   * `legacy` starts on the classic graph/tree chosen by the prefs. The
   * header switch flips between them per page.
   */
  initialView?: 'collab' | 'legacy'
}): ReactNode {
  const { sessionId, active, ctx, onOpenChild } = props
  const collabPreferences = useCollabPreferences()
  const [view, setView] = useState<'collab' | 'legacy'>(props.initialView ?? (collabPreferences.view === 'graph' ? 'legacy' : 'collab'))
  useEffect(() => { if (props.initialView === undefined) setView(collabPreferences.view === 'graph' ? 'legacy' : 'collab') }, [collabPreferences.view, props.initialView])
  const sessions = ctx.sessions

  // The same list feed the official catalog consumes. DSH 0.1.7 publishes the
  // host-computed `subagentCatalog` projection per session and loads every
  // session's projections once per connection, so there is no observe/refresh
  // handshake left to run — the page is a pure reader of the snapshot. A host
  // without the projection store leaves these surfaces empty and the page
  // degrades to its empty state.
  const list = useSyncExternalStore(
    useMemo(() => (callback: () => void) => sessions.list.subscribe(callback), [sessions]),
    useCallback(() => sessions.list.getSnapshot(), [sessions]),
  )
  const byId = list.byId
  // The projected per-parent catalogs, already folded into the view shape the
  // topology consumes (see subagent-catalog.ts).
  const catalogs = useMemo(() => subagentCatalogs(list.projectionsBySession), [list.projectionsBySession])
  // Token usage and turn timing ride the same snapshot: the popover's two
  // extra facts are read here, not fetched (see ./session-metrics.ts).
  const metrics = useMemo(() => sessionMetrics(list.projectionsBySession), [list.projectionsBySession])

  // The topology root: the main agent of the current session's tree.
  const rootId = useMemo(() => rootAncestor(byId, sessionId), [byId, sessionId])
  const rootSummary = rootId === undefined ? undefined : byId[rootId]
  const totals = useMemo(
    () => rootId === undefined
      ? { count: 0, runningCount: 0 }
      : countSubagentDescendants(byId, rootId),
    [byId, rootId],
  )
  const visible = usePageVisible()
  const binding = useTreeBinding(ctx, sessionId)
  const hostCollab = useHostCollab(ctx, sessionId, binding)
  const hasHostCollab = binding !== undefined || hostCollab !== undefined || collabService(ctx) !== undefined
  const hasNativeRunning = rootSummary?.running === true || totals.runningCount > 0
  // PERF-002: with the Host collaboration source mounted, Tree and Graph both
  // render its snapshot; switching views never starts the native live,
  // workflow or route-visibility reads.
  const nativePolling = active && visible && !hasHostCollab
  const live = useSubagentLive(rootId, nativePolling, { hasRunning: hasNativeRunning })
  const runs = useWorkflowRuns(rootId, nativePolling, { hasRunning: hasNativeRunning })
  // The root-led team, straight off the SAME snapshot the catalogs come from
  // (see team-projection.ts): undefined = no team here (no experimental layer,
  // or the root is not a Lead), which is exactly the "hide the strip" state.
  const team = useMemo(
    () => teamProjectionOf(list.projectionsBySession, rootId),
    [list.projectionsBySession, rootId],
  )
  const teamMembers = useMemo(
    () => teamMembersOf(team, live, byId),
    [team, live, byId],
  )

  const [teamBoardCollapsed, setTeamBoardCollapsed] = useState(false)
  const [popover, setPopover] = useState<PagePopover | null>(null)

  // The Host collaboration source (when loaded) also feeds the classic graph
  // its terminal evidence: a node is done/failed/cancelled only on record.
  // TODO(backend-06 PERF-002): the Host tree store replaces the poll below.
  const treeStore = binding?.tree
  // The Host tree store is push-only (no timers), so it follows while the tab is
  // active even in a hidden document; gating it on visibility left a tab opened
  // in the background on the skeleton until the page was focused.
  const storeRead = useStoreSnapshot(treeStore, active)
  const badgeRead = useStoreSnapshot(binding?.badge, active)
  const hostRead = useCollabSnapshot(treeStore === undefined ? hostCollab?.source : undefined, sessionId, active)
  const hostSnapshot = storeRead?.snapshot ?? hostRead?.snapshot
  const outcomes = useMemo(() => hostOutcomes(hostSnapshot), [hostSnapshot])

  const baseModel = useMemo(
    () => (rootId === undefined
      ? []
      : buildTasksModel({
        byId,
        catalogs,
        rootId,
        currentSessionId: sessionId,
        live,
        metrics,
        runs,
        teamMembers,
        teamTasks: team?.tasks ?? [],
        outcomes,
        folded: false,
      })),
    [byId, catalogs, rootId, sessionId, live, metrics, runs, teamMembers, team, outcomes],
  )

  const { rows: runtime, state: runtimeState } = useAgentRuntime(ctx, sessionId, active && visible && !treeStore)
  const model = useMemo(() => {
    const counts = countRunningDescendants(baseModel)
    return baseModel.map(node => node.kind === 'agent'
      ? { ...node, runtime: runtime[node.id], runningDescendants: counts.get(node.id) ?? 0 }
      : node)
  }, [baseModel, runtime])

  /**
   * The tree's agent nodes by their session id — the ONLY sanctioned source of
   * a job's diagnostics target. A jobs row is a roster entry under a WATCHED
   * session (`row.ownerSessionId`) whose real owner is `job.owner`; a roster
   * payload without an owner is announced under the watching session, which is
   * not necessarily the session that owns the job. Resolving through the model
   * therefore answers both halves at once: whether the owning session is in
   * this tree at all, and what that node's address is (the root node has none
   * — it IS the tree's main session — and must be addressed by its own id).
   */
  const agentNodeBySession = useMemo((): ReadonlyMap<string, TasksAgentNode> => {
    const nodes = new Map<string, TasksAgentNode>()
    for (const node of model) if (node.kind === 'agent') nodes.set(node.id, node)
    return nodes
  }, [model])

  /**
   * The diagnostics target of one conversation, when this tree holds its node.
   * The label is the NODE's own — the card's durable label, resolved by the
   * model — never a caller's title: a jobs row only knows the watched
   * session's display title, which is not the owning agent's name.
   */
  const diagnosticsTargetOf = useCallback((ownerId: string): ContextDiagnosticTarget | undefined => {
    const node = agentNodeBySession.get(ownerId)
    if (node === undefined) return undefined
    const address = diagnosticAddressOf(node.id, node.childAddress)
    if (node.parentId !== undefined && address === undefined) return undefined
    return { sessionId: node.id, label: node.label, ...(address === undefined ? {} : { address }) }
  }, [agentNodeBySession])

  /**
   * Show one conversation in the main view. DSH moved child and session
   * navigation OFF `ISessions` (0.1.6's `open` / `openSubagent` are gone from
   * the runtime, and the optional calls this page used were silently dead)
   * onto the workspace face, which owns the main-view selection. The old
   * names stay as the fallback for a host that predates the move.
   */
  const openConversation = useCallback((target: SidebarSubagentAddress | string): void => {
    const workspace = ctx.get('uiWorkspace') as unknown as ConversationNavigation | undefined
    if (typeof workspace?.openSession === 'function') {
      workspace.openSession(target)
      return
    }
    if (typeof target === 'string') sessions.open?.(target)
    else sessions.openSubagent?.(target)
  }, [ctx, sessions])

  /**
   * Show one child session. `'side'` (the default) hands the transcript to the
   * host's OWN right-sidebar tab and leaves the main column alone — that is the
   * native affordance the host's subagent list uses, and it is skipped when the
   * deployment cannot host it (no `subagentchat` type, no right column, or no
   * mounted seat). `'main'` is the old behavior: the shell re-roots the Tasks
   * page on the child and the main view follows.
   */
  const openChild = useCallback((address: SidebarSubagentAddress, place: 'side' | 'main' = 'side'): void => {
    if (place === 'side' && openTranscriptAside(ctx, address)) return
    // Notify the shell first: the jump switches the sidebar to the child
    // session's own layout, and the shell re-opens the Tasks page on top
    // of it (the topology stays rooted at the main agent with the child
    // highlighted) — the README "page stays open" contract.
    onOpenChild?.(address)
    try {
      openConversation(address)
    } catch (error) {
      console.error('[dsh-better-sidebar] open subagent failed:', error)
    }
  }, [ctx, openConversation, onOpenChild])

  /** Jump back to the main agent (the topology root) from its node. */
  const openMain = useCallback((): void => {
    if (rootId === undefined) return
    try {
      openConversation(rootId)
    } catch (error) {
      console.error('[dsh-better-sidebar] open session failed:', error)
    }
  }, [openConversation, rootId])

  const refresh = useCallback((parentSessionId: string): void => {
    // 0.1.7 renamed the per-parent catalog refresh to `refreshProjections`
    // (the projection store owns every session's values now); calling the
    // removed 0.1.6 name alone would make this button a silent no-op.
    const face = sessions as CatalogRefreshFace
    void (face.refreshProjections ?? face.refreshSubagents)?.(parentSessionId)
  }, [sessions])

  /** Jump from the detail window into the node's transcript. */
  const jumpToNode = useCallback((node: TasksAgentNode, place: 'side' | 'main' = 'side'): void => {
    if (node.childAddress !== undefined) {
      openChild(node.childAddress, place)
      setPopover(null)
      return
    }
    if (node.parentId === undefined) {
      openMain()
      setPopover(null)
    }
  }, [openChild, openMain])

  /**
   * Whether this deployment can host a child transcript in its right column.
   * Read once per ctx (the services arrive with the profile, not later), and it
   * drives whether the detail window offers the choice at all.
   */
  const asideAvailable = useMemo(() => hasTranscriptAside(ctx), [ctx])

  /** Open the shared task window from a board row (undefined = create). */
  const openTaskFromBoard = useCallback((
    task: { id: string } | undefined,
    anchor: HTMLElement,
  ): void => {
    setPopover({ kind: 'task', taskId: task?.id, anchor })
  }, [])

  /** Open the shared task window by id (node task lines, detail lists). */
  const openTaskById = useCallback((taskId: string, anchor: HTMLElement): void => {
    setPopover({ kind: 'task', taskId, anchor })
  }, [])

  const agentCount = totals.count + 1

  /** The tree's ordered job rows (owner-labeled, off the host's push roster). */
  const treeJobs = useTreeJobs(ctx, byId, rootId, sessionId, active)
  const jobRows = treeJobs.rows
  // Only the open panel's job is observed: the host streams output per observer.
  const openJob = popover?.kind === 'job'
    ? jobRows.find(row => row.job.id === popover.jobId)
    : undefined
  useJobObservation(treeJobs.jobs, openJob?.ownerSessionId, openJob?.job.id)
  const observedJob = openJob === undefined ? undefined : treeJobs.observed[openJob.job.id]

  /** Catalogs that failed to load (surfaced as one banner in both modes). */
  const failedParents = useMemo(
    () => Object.entries(catalogs)
      .filter(([, catalog]) => catalog?.state === 'error')
      .map(([parent]) => parent),
    [catalogs],
  )

  const readyEmpty = rootId !== undefined
    && catalogs[rootId]?.state === 'ready'
    && catalogs[rootId]?.entries.length === 0
    && runs.length === 0
    && teamMembers.length === 0
    && !Object.values(byId).some(
      summary => summary.origin === 'subagent' && summary.parentId === rootId
        && !isSideThreadSummary(summary),
    )

  // The collaboration tree: the Host plugin's source when it is loaded,
  // otherwise the native adapter over the mirrors this page already holds.
  const nativeSnapshot = useMemo(
    () => (rootId === undefined || hostCollab !== undefined ? undefined : nativeCollabSnapshot({
      nodes: model, rootId, currentSessionId: sessionId, now: Date.now(), canSend: false, canInterrupt: false,
    })), [rootId, hostCollab, model, sessionId],
  )
  const collabSnapshot = useMemo(() => withLiveRoutes(hostSnapshot ?? nativeSnapshot, runtime), [hostSnapshot, nativeSnapshot, runtime])
  const treeState = storeRead !== undefined
    ? deriveTreeRead({ kind: 'store', read: storeRead })
    : hostCollab !== undefined
      ? deriveTreeRead({ kind: 'poll', read: hostRead })
      : deriveTreeRead({ kind: 'native', snapshot: nativeSnapshot })
  const nativeActions = useMemo(() => nativeCollabActions({
    rootId,
    addressOf: id => nativeSnapshot?.nodes[id]?.childAddress,
    openChild: (address) => { openChild(address) },
    openRoot: openMain,
  }), [rootId, nativeSnapshot, openChild, openMain])
  const collabActions = hostCollab !== undefined ? hostCollab.actions : nativeActions
  /**
   * The collab panel's default "open" verb: a child transcript goes to the
   * host's right-column subagent tab and the main column keeps the parent
   * conversation. `false` = this deployment cannot host that tab (the panel
   * then falls back to the data source's main-view jump).
   */
  const openCollaboratorAside = useCallback((node: CollabNode): boolean =>
    node.childAddress === undefined ? false : openTranscriptAside(ctx, node.childAddress), [ctx])
  // Questions can wait for the user before (or without) any child: keep the
  // decision queue reachable even when the tree itself is empty.
  const routes = useMemo(() => nodeRouteAccess(ctx, node => node.childAddress !== undefined && openTranscriptAside(ctx, node.childAddress)), [ctx])
  const collabPending = hostSnapshot !== undefined && openQuestions(hostSnapshot).length > 0

  const viewSwitch = (
    <SegmentedControl
      id={`collab-view-${sessionId}`}
      value={view}
      label={t('collabViewLabel')}
      options={[{ value: 'collab', label: t('collabViewTree') }, { value: 'legacy', label: t('collabViewGraph') }]}
      onChange={setView}
      className={collabCss.viewSwitch}
    />
  )

  const snapshotCounts = useMemo(() => (collabSnapshot ? collabCounts(collabSnapshot) : undefined), [collabSnapshot])
  const totalSubagents = badgeRead?.value?.total ?? (snapshotCounts ? Math.max(totals.count, snapshotCounts.total) : totals.count)
  const runningSubagents = badgeRead?.value?.running ?? snapshotCounts?.running ?? totals.runningCount
  const countLabel = totalSubagents === 0
    ? undefined
    : runningSubagents > 0
      ? t('subagentCountRunning', { count: totalSubagents, running: runningSubagents })
      : t('subagentCount', { count: totalSubagents })

  const closePopover = useCallback((): void => { setPopover(null) }, [])

  // A popover whose subject left the model (a settled job dropped from the
  // mirror, a tree switch) closes itself.
  useEffect(() => {
    if (popover === null) return
    if (popover.kind === 'job' && !jobRows.some(row => row.job.id === popover.jobId)) setPopover(null)
    if (popover.kind === 'node' && !model.some(node => node.id === popover.nodeId)) setPopover(null)
    if (popover.kind === 'workflow' && !model.some(node => node.id === popover.nodeId)) setPopover(null)
  }, [popover, jobRows, model])

  /** The current popover's resolved content (subjects re-resolve live). */
  const popoverContent = ((): ReactNode => {
    if (popover === null) return null
    if (popover.kind === 'task') {
      if (team === undefined || rootId === undefined) return null
      const task = popover.taskId === undefined
        ? undefined
        : (team.tasks ?? []).find(candidate => candidate.id === popover.taskId)
      // A task that vanished (deleted elsewhere) closes the window instead of
      // showing a stale card.
      if (popover.taskId !== undefined && task === undefined) return null
      return (
        <TaskWindow
          rootId={rootId}
          task={task}
          members={teamMembers}
          ctx={ctx}
          onClose={closePopover}
          anchor={popover.anchor}
        />
      )
    }
    if (popover.kind === 'job') {
      const row = jobRows.find(candidate => candidate.job.id === popover.jobId)
      if (row === undefined) return null
      return (
        <JobOutputWindow
          jobs={treeJobs.jobs}
          ownerSessionId={row.ownerSessionId}
          job={row.job}
          observed={treeJobs.observed[row.job.id]}
          anchor={popover.anchor}
          onClose={closePopover}
          diagnostics={row.job.owner === undefined ? undefined : diagnosticsTargetOf(row.job.owner)}
        />
      )
    }
    const node = model.find(candidate => candidate.id === popover.nodeId)
    if (node === undefined) return null
    if (popover.kind === 'workflow' && node.kind === 'workflow') {
      return (
        <WorkflowNodePopover
          node={node as TasksWorkflowNode}
          onJumpMember={(address) => { openChild(address); setPopover(null) }}
        />
      )
    }
    if (popover.kind === 'node' && node.kind === 'agent') {
      return (
        <AgentNodePopover
          node={node}
          routeRpc={active && visible && runtimeState !== 'forbidden' ? ctx.connection?.rpc : undefined}
          asideAvailable={asideAvailable}
          onJump={jumpToNode}
          onOpenTask={openTaskById}
          onClose={closePopover}
        />
      )
    }
    return null
  })()

  return (
    <div className={legacy.subagent} style={{ position: 'relative' }}>
      <div className={legacy.subagentHeader}>
        <span className={legacy.subagentHeading}>
          <span className={legacy.subagentTitle}>{t('subagent')}</span>
          {rootSummary?.displayTitle !== undefined && rootSummary.displayTitle !== '' && (
            <>
              <span className={legacy.subagentSep} aria-hidden="true">·</span>
              {/*
                The session the tree is rooted at: the header's subject, not the
                page name. It yields first when the row runs out of room, and
                carries the full title as a tooltip so a clipped one stays readable.
              */}
              <span className={legacy.subagentSubject} title={rootSummary.displayTitle}>
                {rootSummary.displayTitle}
              </span>
            </>
          )}
        </span>
        {countLabel !== undefined && <span className={legacy.subagentCount}>{countLabel}</span>}
        {viewSwitch}
      </div>
      {rootId !== undefined && team !== undefined && (
        <TeamBoard
          rootId={rootId}
          members={teamMembers}
          tasks={team.tasks ?? []}
          onOpenTask={openTaskFromBoard}
          collapsed={teamBoardCollapsed}
          onToggleCollapsed={() => { setTeamBoardCollapsed(current => !current) }}
        />
      )}
      {failedParents.length > 0 && (
        <div className={legacy.subagentError}>
          <span>{t('catalogLoadFailed', { count: failedParents.length })}</span>
          {/* Host outline Button (28px); the module class keeps the retry from
              being squeezed by the banner's message. */}
          <Button
            variant="outline"
            size="sm"
            className={legacy.subagentErrorRetry}
            icon={<IconRefreshOutlineRegular size={14} />}
            onClick={() => { for (const parent of failedParents) refresh(parent) }}
          >
            {t('retry')}
          </Button>
        </div>
      )}
      {(hostCollab === undefined ? readyEmpty : treeState.confirmedEmpty) && !(view === 'collab' && collabPending) && (
        <div className={legacy.subagentEmpty}>
          <div>{t('subagentEmpty')}</div>
          <div className={legacy.subagentEmptyHint}>{t('subagentEmptyDesc')}</div>
        </div>
      )}
      {(rootId !== undefined || hostCollab !== undefined) && (
        <CollabPanel routes={routes} snapshot={collabSnapshot} read={treeStore !== undefined && storeRead !== undefined ? storePanelRead(treeStore, storeRead) : hostRead} confirmedEmpty={treeState.confirmedEmpty} treeStatus={treeState.status} parents={storeRead?.parents} retainParent={treeStore?.retainParent} actions={collabActions} active={active} view={view === 'legacy' ? 'graph' : 'tree'} openAside={openCollaboratorAside} />
      )}
      <JobsDrawer
        rows={jobRows}
        agentCount={agentCount}
        jobs={treeJobs.jobs}
        observed={observedJob}
        openJobId={popover?.kind === 'job' ? popover.jobId : undefined}
        // The page's own visibility, exactly as the pollers read it: a parked
        // Tasks tab keeps the drawer's rows (they are already rendered) but
        // runs no per-second clock.
        visible={active}
        onOpenOutput={(row, anchor) => {
          setPopover(popover?.kind === 'job' && popover.jobId === row.job.id
            ? null
            : { kind: 'job', jobId: row.job.id, anchor })
        }}
      />
      {/*
        Two surfaces, two lifecycles: the job output is a PERSISTENT window
        (its own frame, closed by its button/Escape only), while node and
        workflow details stay anchored popovers on the 280px card.
      */}
      {popover?.kind === 'job'
        ? popoverContent
        : popover?.kind === 'task'
          ? popoverContent
          : (
            <AnchoredPopover anchor={popover?.anchor ?? null} onClose={closePopover} width={280}>
              {popoverContent}
            </AnchoredPopover>
          )}
    </div>
  )
}
