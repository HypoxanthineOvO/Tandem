/**
 * Actions available without the Host plugin. Opening a node reuses the Tasks
 * page's navigation (child transcript in the host's right column when it can
 * host one, else the main view; the root opens by id). The native client has
 * no message / interrupt / answer verb for arbitrary tree nodes, so those
 * resolve `ok: false` — and the adapter reports `capabilities.send` /
 * `interrupt` false so the UI disables them up front.
 */
import { t } from '../locales.ts'
import type { CollabActions, CollabAddress } from './collab-snapshot.ts'

export interface NativeNavigation {
  /** Resolve a node id to its address (undefined for the root / unknown). */
  addressOf(nodeId: string): CollabAddress | undefined
  rootId: string | undefined
  openChild(address: CollabAddress): void
  openRoot(): void
}

export function nativeCollabActions(nav: NativeNavigation): CollabActions {
  const unavailable = async () => ({ ok: false, message: t('collabSendUnavailable') })
  return {
    openSession: async (nodeId) => {
      if (nodeId === nav.rootId) { nav.openRoot(); return { ok: true } }
      const address = nav.addressOf(nodeId)
      if (address === undefined) return { ok: false, message: t('collabOpenUnavailable') }
      nav.openChild(address)
      return { ok: true }
    },
    sendMessage: unavailable,
    stop: unavailable,
    stageAnswer: unavailable,
    answerQuestions: unavailable,
  }
}
