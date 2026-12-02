/**
 * The Tasks page's polled native feeds, shared by the page and the "● N"
 * collaboration drawer: the live preview map (`subagents.live`) and the
 * folded workflow runs (`workflows.list`). Moved verbatim from SubagentView;
 * both pollers stay self-scheduling and visibility-gated.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SidebarChildLiveView } from '../../context-types.ts'
import type { WorkflowRunView } from '../../workflow-runs.ts'
import type { ProcessActivitySummary } from '../../process-activity.ts'
import { api } from '../api.ts'
import { usePolling } from '../use-polling.ts'

/** Poll cadence of the live "last text + tool call" lines while a child runs. */
const POLL_MS = 3000
/** Poll cadence of the workflow-run and team views while the page is visible. */
const TELEMETRY_POLL_MS = 5000

/** The empty live map / run list: ONE identity, so a reset that changes
 *  nothing (or a poll that returns nothing) never re-renders the page. */
const NO_LIVE: Readonly<Record<string, SidebarChildLiveView>> = {}
const NO_RUNS: readonly WorkflowRunView[] = []

/**
 * Whether two activity summaries say the same thing. Every field the cards
 * read is compared — the activity line (`running`, `preparing`,
 * `runningDetail`) and the settled tally (`counts`) — and nothing else, so a
 * re-serialized but equal summary is not a change.
 */
function sameSummary(left: ProcessActivitySummary | undefined, right: ProcessActivitySummary | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  if (left.running !== right.running || left.preparing !== right.preparing
    || left.runningDetail !== right.runningDetail || left.counts.length !== right.counts.length) return false
  return left.counts.every((entry, index) => {
    const other = right.counts[index]!
    return entry.kind === other.kind && entry.count === other.count
  })
}

/** Whether two children's live views say the same thing (see the card render
 *  sites for the fields: the running flag, the detail text, the summary). */
function sameLiveView(left: SidebarChildLiveView | undefined, right: SidebarChildLiveView | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.running === right.running && left.lifecycle?.status === right.lifecycle?.status
    && left.lifecycle?.source === right.lifecycle?.source && left.lifecycle?.seq === right.lifecycle?.seq && left.text === right.text
    && left.lastEventTime === right.lastEventTime && sameSummary(left.summary, right.summary)
}

/**
 * Whether two `subagents.live` answers are the same map. The route answers with
 * a FRESH object graph on every tick; publishing it unconditionally re-derived
 * the whole agent tree and the graph layout every 3 s although nothing had
 * changed.
 */
function sameLive(
  left: Readonly<Record<string, SidebarChildLiveView>>,
  right: Readonly<Record<string, SidebarChildLiveView>>,
): boolean {
  if (left === right) return true
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && sameLiveView(left[key], right[key]))
}

/** Whether two workflow-run answers are the same list (runs → phases →
 *  members, field by field). */
function sameRuns(left: readonly WorkflowRunView[], right: readonly WorkflowRunView[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((run, index) => {
    const other = right[index]!
    if (run.runId !== other.runId || run.name !== other.name
      || run.originSessionId !== other.originSessionId || run.status !== other.status
      || run.stopReason !== other.stopReason || run.startedSeq !== other.startedSeq
      || run.startedAt !== other.startedAt || run.finishedAt !== other.finishedAt
      || run.phases.length !== other.phases.length) return false
    return run.phases.every((phase, phaseIndex) => {
      const peer = other.phases[phaseIndex]!
      if (phase.title !== peer.title || phase.members.length !== peer.members.length) return false
      return phase.members.every((member, memberIndex) => {
        const mate = peer.members[memberIndex]!
        return member.seq === mate.seq && member.label === mate.label && member.phase === mate.phase
          && member.childId === mate.childId && member.outcome === mate.outcome
      })
    })
  })
}

export interface NativeFeedOptions {
  /** Whether any session in the tree is actively running; idle settled trees stop repeat polling after the initial read. */
  hasRunning?: boolean
}

/**
 * One shared live-preview poller for the whole tree. At most ONE
 * `subagents.live` request in flight (self-scheduling); a response settling
 * after the poller stopped is dropped via the aborted signal.
 */
export function useSubagentLive(
  rootId: string | undefined,
  active: boolean,
  options?: NativeFeedOptions,
): Readonly<Record<string, SidebarChildLiveView>> {
  const [live, setLive] = useState<Readonly<Record<string, SidebarChildLiveView>>>(NO_LIVE)
  const [fetchedRoot, setFetchedRoot] = useState<string | undefined>(undefined)
  /**
   * What has been PUBLISHED. An equal answer must not reach React at all: even
   * handing `setLive` an updater that returns the previous state lets React
   * render the component once ("React may still need to render that specific
   * component again before bailing out"), and one render re-derives the whole
   * tasks model and the graph layout hanging off it.
   */
  const published = useRef<Readonly<Record<string, SidebarChildLiveView>>>(NO_LIVE)

  // A new tree must never inherit another root's live previews.
  useEffect(() => {
    published.current = NO_LIVE
    setLive(current => (Object.keys(current).length === 0 ? current : NO_LIVE))
  }, [rootId])

  const poll = useCallback(async (signal: AbortSignal): Promise<void> => {
    if (rootId === undefined) return
    const result = await api.subagentsLive(rootId, signal)
    if (signal.aborted) return
    setFetchedRoot(current => (current === rootId ? current : rootId))
    // The route answers with FRESH objects every tick; publishing them as-is
    // re-derived the agent tree (and the graph layout) every 3 s although
    // nothing had changed.
    if (sameLive(published.current, result.live)) return
    published.current = result.live
    setLive(current => (sameLive(current, result.live) ? current : result.live))
  }, [rootId])
  const hasActiveLive = Object.values(live).some(entry => entry.running === true)
  const shouldPoll = rootId !== undefined && active && (fetchedRoot !== rootId || options?.hasRunning === true || hasActiveLive)
  usePolling(shouldPoll, poll, {
    intervalMs: POLL_MS,
    mode: 'self-scheduling',
    immediate: true,
  })

  return live
}

/** The folded workflow runs of the tree (poll-driven; empty when none). */
export function useWorkflowRuns(
  rootId: string | undefined,
  active: boolean,
  options?: NativeFeedOptions,
): readonly WorkflowRunView[] {
  const [runs, setRuns] = useState<readonly WorkflowRunView[]>(NO_RUNS)
  const [fetchedRoot, setFetchedRoot] = useState<string | undefined>(undefined)
  const published = useRef<readonly WorkflowRunView[]>(NO_RUNS)
  useEffect(() => {
    published.current = NO_RUNS
    setRuns(current => (current.length === 0 ? current : NO_RUNS))
  }, [rootId])
  const poll = useCallback(async (signal: AbortSignal): Promise<void> => {
    if (rootId === undefined) return
    const result = await api.workflowsList(rootId, signal)
    if (signal.aborted) return
    setFetchedRoot(current => (current === rootId ? current : rootId))
    // Same identity rule as the live map: the run list is a model dependency,
    // so an equal answer (the common case — a run's phases only move when an
    // event commits) must publish nothing.
    if (sameRuns(published.current, result.runs)) return
    published.current = result.runs
    setRuns(current => (sameRuns(current, result.runs) ? current : result.runs))
  }, [rootId])
  const hasRunningWorkflow = runs.some(run => run.status === 'running')
  const shouldPoll = rootId !== undefined && active && (fetchedRoot !== rootId || options?.hasRunning === true || hasRunningWorkflow)
  usePolling(shouldPoll, poll, {
    intervalMs: TELEMETRY_POLL_MS,
    mode: 'self-scheduling',
    immediate: true,
  })
  return runs
}

