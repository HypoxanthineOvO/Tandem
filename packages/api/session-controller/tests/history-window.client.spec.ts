/**
 * Bounded passive history (B-14): the Session opts in to `historyWindow` on
 * follow, pages backwards from the opening cut, reopens on rebase, retries
 * indexing, and reports unavailable history instead of an empty conversation.
 */

import { describe, expect, vi } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { Session } from '../src/client/sessions/session.ts'
import type { SessionFollowRequest, SessionPageRequest } from '../src/types.ts'
import { historyValue, plainTurn } from './event-script.client.ts'
import { sessionBench } from './remote/bench.client.ts'
import { FOLLOW, PAGE, followSnapshot } from './remote/session.client.ts'

const it = createClientTest({ roster: webApp.closure(['@deepseek-ai/dsh-api-gateway']) })
const SID = 'fk-hw' as SessionId
const ADDRESS = { kind: 'session', sessionId: SID } as const

function seqs(session: Session): number[] {
  return session.eventSource.getSnapshot().entries.map(entry => entry.event.seq)
}

/** A follow script whose opening snapshot carries bounded cut fields. */
function boundedFollow(
  mock: RemoteMock,
  openings: readonly ({ events: readonly SessionEvent[]; beforeSeq: number; hasMore: boolean; cursor?: string } | RemoteError<'session/history-indexing'>)[],
): void {
  let index = 0
  mock.stream(FOLLOW, async ([request], stream) => {
    const opening = openings[Math.min(index, openings.length - 1)]!
    index += 1
    if (opening instanceof RemoteError) { stream.fail(opening); return }
    const follow = request as SessionFollowRequest
    const snapshot = followSnapshot(historyValue(opening.events, opening.hasMore), follow)
    const first = opening.events[0]?.seq ?? 0
    stream.push({
      ...snapshot,
      throughSeq: snapshot.cursor,
      firstSeq: first,
      beforeSeq: opening.beforeSeq,
      ...opening.cursor === undefined ? {} : { historyCursor: opening.cursor },
    })
  })
}

describe('bounded history window (B-14)', () => {
  it('opts in on follow and pages from the fixed opening cut with the returned cursor', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, '最旧', '答')
    const older = plainTurn(SessionSeq(6), 1, '旧', '答')
    const latest = plainTurn(SessionSeq(12), 2, '新', '答')
    const session = await sessionBench(mock, start, SID)
    boundedFollow(mock, [{ events: latest, beforeSeq: 12, hasMore: true, cursor: 'c1' }])
    mock.remote.session.page.mockImplementation(async (request: SessionPageRequest) => request.beforeSeq === 12
      ? ok({ ...historyValue(older, true), throughSeq: 17, firstSeq: 6, beforeSeq: 6, historyCursor: 'c2' })
      : ok({ ...historyValue(oldest, false), throughSeq: 17, firstSeq: 0, beforeSeq: 0 }))
    await session.open()
    expect(mock.log.requests(FOLLOW)).toMatchObject([{ address: ADDRESS, historyWindow: { latestTurns: 2 }, assistantStream: true }])
    expect(mock.log.requests(FOLLOW)[0]).not.toHaveProperty('maxMessages')
    await session.loadOlder()
    await session.loadOlder()
    expect(mock.log.requests(PAGE)).toEqual([
      { address: ADDRESS, historyWindow: { latestTurns: 2 }, throughSeq: 17, beforeSeq: 12, historyCursor: 'c1' },
      { address: ADDRESS, historyWindow: { latestTurns: 2 }, throughSeq: 17, beforeSeq: 6, historyCursor: 'c2' },
    ])
    expect(seqs(session)).toEqual([...oldest, ...older, ...latest].map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyStatus: 'ready' })
  })

  it('opens an empty bounded window (throughSeq -1) as an empty, ready conversation with no page reads', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    boundedFollow(mock, [{ events: [], beforeSeq: 0, hasMore: false }])
    await session.open()
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', hasMore: false, historyStatus: 'ready' })
    expect(seqs(session)).toEqual([])
    await session.loadOlder()
    expect(mock.log.requests(PAGE)).toEqual([])
  })

  it('drops loaded pages and reopens follow once on history-rebase', async ({ mock, start }) => {
    const latest = plainTurn(SessionSeq(12), 2, '新', '答')
    const rebased = [...latest, ...plainTurn(SessionSeq(18), 3, '更新', '答')]
    const session = await sessionBench(mock, start, SID)
    boundedFollow(mock, [
      { events: latest, beforeSeq: 12, hasMore: true, cursor: 'c1' },
      { events: rebased, beforeSeq: 12, hasMore: true, cursor: 'r1' },
    ])
    mock.remote.session.page.mockImplementation(async () => ({ ok: false, error: new RemoteError('session/history-rebase', 'History changed.', {}) }))
    await session.open()
    await session.loadOlder()
    await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(2) })
    await vi.waitFor(() => { expect(seqs(session)).toEqual(rebased.map(event => event.seq)) })
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })

  it('retries a page while the Host is indexing and does not show an empty state', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(6), 1, '旧', '答')
    const latest = plainTurn(SessionSeq(12), 2, '新', '答')
    const session = await sessionBench(mock, start, SID)
    boundedFollow(mock, [{ events: latest, beforeSeq: 12, hasMore: true, cursor: 'c1' }])
    let calls = 0
    mock.remote.session.page.mockImplementation(async () => {
      calls += 1
      return calls === 1
        ? { ok: false, error: new RemoteError('session/history-indexing', 'Preparing', { status: 'indexing', retryAfterMs: 1 }) }
        : ok({ ...historyValue(older, false), throughSeq: 17, firstSeq: 6, beforeSeq: 6 })
    })
    await session.open()
    await session.loadOlder()
    const pages = mock.log.requests(PAGE)
    expect(pages).toHaveLength(2)
    expect(pages[1]).toEqual(pages[0])
    expect(seqs(session)).toEqual([...older, ...latest].map(event => event.seq))
    expect(session.getSnapshot().historyStatus).toBe('ready')
  })

  it('stays loading while follow is indexing, then opens', async ({ mock, start }) => {
    const latest = plainTurn(SessionSeq(12), 2, '新', '答')
    const session = await sessionBench(mock, start, SID)
    boundedFollow(mock, [
      new RemoteError('session/history-indexing', 'Preparing', { status: 'indexing', retryAfterMs: 1 }),
      { events: latest, beforeSeq: 12, hasMore: true },
    ])
    const opening = session.open()
    expect(session.getSnapshot().openState).toBe('loading')
    await opening
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    expect(session.getSnapshot().historyStatus).toBe('ready')
    expect(seqs(session)).toEqual(latest.map(event => event.seq))
  })

  it('reports unavailable history instead of an empty conversation', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    boundedFollow(mock, [{ events: plainTurn(SessionSeq(12), 2, '新', '答'), beforeSeq: 12, hasMore: true, cursor: 'c1' }])
    mock.remote.session.page.mockImplementation(async () => ({ ok: false, error: new RemoteError('session/history-unavailable', 'unavailable', {}) }))
    await session.open()
    await session.loadOlder()
    expect(session.getSnapshot().historyStatus).toBe('unavailable')
    expect(seqs(session)).toEqual(plainTurn(SessionSeq(12), 2, '新', '答').map(event => event.seq))
  })
})
