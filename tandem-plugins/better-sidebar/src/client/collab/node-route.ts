/**
 * Task-node model change (stage-1 review P1-8, G-1/C-9, SB-007).
 *
 * A local (native) node's route belongs to its own Session: the lock readback
 * comes from the shared per-session route control
 * (`ctx.modelDirectories.routeControlFor(nodeId)`, the same instance the
 * composer and session settings read), and the change itself goes through the
 * shared model picker of that Session (`ctx.modelSelectionPresenter.open`),
 * so the main view, the right column and the parent's tree all follow the one
 * Host write. Only an external node without a writer, or a real lock read
 * back from the Host, disables the action. This module never writes a route
 * itself and never reaches into ui-model-selection internals.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { Context } from '../../context-types.ts'
import { t } from '../locales.ts'
import type { CollabNode } from './collab-snapshot.ts'

/** The structural face of one Session's route-control readback. */
interface RouteLock { readonly axis: string; readonly reasonCode: string }
interface RouteState {
  readonly constraints: { readonly locks: readonly RouteLock[]; readonly canChangeModel: boolean; readonly canChangeProvider: boolean } | null
  /** Selection readback; `pendingActivation` means the next request will use `selection.next`. */
  readonly selection?: {
    readonly pendingActivation: boolean
    readonly selection: { readonly next: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null }
  } | null
}
export interface NodeRouteControl {
  readonly store: { getSnapshot(): RouteState; subscribe(listener: () => void): () => void }
  refresh(): Promise<unknown>
}

/** What a task node's "change model" action needs from the client. */
export interface NodeRouteAccess {
  /** The node Session's shared route control, or undefined when that Session is not resident. */
  routeFor(nodeId: string): NodeRouteControl | undefined
  /** Open the shared model picker of the node's own Session. */
  changeModel(node: CollabNode): void
}

/**
 * Why a node's model cannot change, or undefined when it can.
 * @param node - the task node.
 * @param state - its Session's route readback (null constraints = not read yet: allowed, the picker re-checks).
 */
export function modelChangeDisabledReason(node: CollabNode, state: RouteState | undefined): string | undefined {
  if (node.backend.kind === 'external') return t('collabModelExternal')
  const constraints = state?.constraints
  if (constraints === null || constraints === undefined) return undefined
  if (constraints.canChangeModel || constraints.canChangeProvider) return undefined
  const lock = constraints.locks.find(item => item.axis !== 'summaryModel')
  return lock?.reasonCode === 'inherited' ? t('collabModelLockedInherited') : t('collabModelLocked')
}

const NO_STATE: RouteState = { constraints: null }
const IDLE = { getSnapshot: () => NO_STATE, subscribe: () => () => {} }

/**
 * The live disabled reason of one node's model action; reads the node Session's
 * locks once when shown (shared dedupe in the route control).
 * @param access - the client's route access, if any.
 * @param node - the node shown.
 * @param visible - whether the action is on screen.
 */
export function useModelChangeReason(access: NodeRouteAccess | undefined, node: CollabNode, visible: boolean): string | undefined {
  const control = useMemo(() => (visible && node.backend.kind === 'native' ? access?.routeFor(node.id) : undefined), [access, node.id, node.backend.kind, visible])
  const store = control?.store ?? IDLE
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  useEffect(() => { if (control !== undefined && control.store.getSnapshot().constraints === null) void control.refresh() }, [control])
  if (access === undefined && node.backend.kind !== 'external') return t('collabModelUnavailable')
  return modelChangeDisabledReason(node, state)
}

/**
 * The model a node's next request will use after a change made from any
 * surface, read from the same per-session route control the composer reads.
 * Undefined unless the Host reports a pending activation.
 * @param access - the client's route access, if any.
 * @param node - the node shown.
 * @returns the pending next route, or undefined.
 */
export function usePendingNextRoute(access: NodeRouteAccess | undefined, node: CollabNode): { provider: string; model: string } | undefined {
  const control = useMemo(() => (node.backend.kind === 'native' ? access?.routeFor(node.id) : undefined), [access, node.id, node.backend.kind])
  const store = control?.store ?? IDLE
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const selection = state.selection
  return selection?.pendingActivation === true && selection.selection.next !== null ? selection.selection.next : undefined
}

interface ModelDirectoriesFace { routeControlFor(sessionId: string): NodeRouteControl }
interface PresenterFace { open(sessionId: string): void }

/**
 * Build the route access from the client context.
 * @param ctx - the client context.
 * @param openNode - put the node's conversation on screen (its composer registers the picker).
 * @returns the access, or undefined when the model selection plugin is absent.
 */
export function nodeRouteAccess(ctx: Context, openNode: (node: CollabNode) => boolean): NodeRouteAccess | undefined {
  const directories = (ctx.get as (name: string) => unknown)('modelDirectories') as ModelDirectoriesFace | undefined
  if (directories === undefined) return undefined
  return {
    routeFor: (nodeId) => {
      try {
        return directories.routeControlFor(nodeId)
      } catch {
        // The Session is not resident yet; the picker reads its locks once opened.
        return undefined
      }
    },
    changeModel: (node) => {
      const presenter = (): PresenterFace | undefined => (ctx.get as (name: string) => unknown)('modelSelectionPresenter') as PresenterFace | undefined
      const tryOpen = (): boolean => {
        try {
          presenter()?.open(node.id)
          return presenter() !== undefined
        } catch {
          // The node's composer has not registered its picker yet.
          return false
        }
      }
      if (tryOpen()) return
      if (!openNode(node)) return
      // The node's conversation mounts its composer, which registers the
      // picker; poll a few frames (bounded) instead of guessing a delay.
      let attempts = 0
      const retry = (): void => {
        if (tryOpen() || ++attempts >= 20) return
        setTimeout(retry, 100)
      }
      setTimeout(retry, 50)
    },
  }
}
