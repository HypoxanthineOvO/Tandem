// @vitest-environment jsdom
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { expect, it } from 'vitest'
import { useCollabSnapshot } from '../src/client/collab/collab-source.ts'
import type { CollabDataSource, CollabSnapshot } from '../src/client/collab/collab-snapshot.ts'
import { renderRoot, setupReactAct } from './test-utils.ts'
setupReactAct()
it('U02 consumes RuntimeRow from the host client service and clears actual on unavailable', async () => {
  let update: ((snapshot: CollabSnapshot) => void) | undefined
  const snapshot = (runtime: unknown, revision: number): CollabSnapshot => ({
    revision, at: 1, rootId: 'root', currentSessionId: 'root', questions: [], source: 'host',
    nodes: { root: { id: 'root', runtime } },
  } as unknown as CollabSnapshot)
  const wire = { sessionId: 'root', history: [], actualState: 'observed',
    actual: { logical: { provider: 'provider', model: 'logical' }, dispatch: { provider: 'provider', model: 'physical' } } }
  const source = { getSnapshot: async () => snapshot(wire, 1), subscribe: (listener: (snapshot: CollabSnapshot) => void) => {
    update = listener; return () => { update = undefined }
  } } as CollabDataSource
  function Probe() {
    const current = useCollabSnapshot(source, true)
    return createElement('span', {}, current?.nodes.root?.runtime?.actual?.model ?? 'unavailable')
  }
  const view = renderRoot(createElement(Probe))
  await act(async () => { await Promise.resolve() })
  expect(view.container.textContent).toBe('physical')
  await act(async () => { update!(snapshot({ ...wire, actualState: 'unavailable' }, 2)) })
  expect(view.container.textContent).toBe('unavailable')
  view.unmount()
})
