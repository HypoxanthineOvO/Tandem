/** Untrusted, disposable physical index over one canonical JSONL generation. */
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { scheduler } from 'node:timers/promises'
import { decodeSeqRanges, SessionSeq, type SessionEvent, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import { assertContiguous, validateStoredEvents, type SessionHistoryWindowOptions, type SessionHistoryWindowRequest, type SessionPersistenceReadTicket } from '@deepseek-ai/dsh-session-persistence'
import { boundedZstdFrame, scanZstdFrames } from './zstd.ts'
import type { JsonlCompression } from './format.ts'

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024
const MAX_INDEX_BYTES = 2 * 1024 * 1024
const MAX_FRAME_BYTES = 2 * 1024 * 1024
const MAX_WINDOW_PLAIN_BYTES = 4 * 1024 * 1024
const MAX_WINDOW_EVENTS = 512
type Frame = [
  offset: number, bytes: number, firstSeq: number, lastSeq: number,
  checksum: string, prefix: string, expandedBytes: number,
]
export interface HistoryFrameIndex {
  readonly stamp: string
  readonly lineage: string
  readonly inherited: SessionLogOffset
  torn: boolean
  through: number
  readonly turns: number[]
  readonly frames: Frame[]
  checkpoint?: unknown
  bytes: number
}
interface ReadCounters { reads: number }

/** One physical selection, never returned across the persistence service. */
export interface HistoryIndexSource {
  readonly path: string
  readonly lineage: string
  readonly compression: JsonlCompression
  readonly ticket: SessionPersistenceReadTicket
}

/** Fixed resource limits or corrupt derived index prevent bounded delivery. */
export class FrameIndexUnavailable extends Error {}

/** SHA-256 binds ranges to bytes and commits each complete prefix in frame order. */
function hash(bytes: Buffer | string): string { return createHash('sha256').update(bytes).digest('hex') }
async function readBytes(
  file: Awaited<ReturnType<typeof open>>, length: number, offset: number, signal?: AbortSignal, counters?: ReadCounters,
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(bytes, filled, Math.min(64 * 1024, length - filled), offset + filled)
    if (counters !== undefined) counters.reads++
    if (bytesRead === 0) throw new FrameIndexUnavailable('Physical read ended before the indexed range')
    filled += bytesRead
  }
  signal?.throwIfAborted()
  return bytes
}

async function plain(source: HistoryIndexSource, bytes: Buffer): Promise<Buffer> {
  if (source.compression === 'none') return bytes
  try { return await boundedZstdFrame(bytes, MAX_FRAME_BYTES) }
  catch (error: unknown) { throw new FrameIndexUnavailable('Frame cannot be decoded within the range budget', { cause: error }) }
}

/**
 * Validate the whole current-generation authority once on the background indexing path, then retain indexed offsets in memory.
 * @param source - verified physical selection.
 * @param signal - provider-lifetime cancellation.
 * @param checkpoint - optional query-owned checkpoint builder.
 */
export async function buildFrameIndex(
  source: HistoryIndexSource, signal: AbortSignal, checkpoint?: SessionHistoryWindowOptions['checkpoint'],
): Promise<HistoryFrameIndex | undefined> {
  const size = source.ticket.snapshot.sizeBytes
  if (!size || size > MAX_ARTIFACT_BYTES) throw new FrameIndexUnavailable('Artifact exceeds the background index budget')
  await using authority = await source.ticket.open({ signal })
  const log = (await authority.read(0, undefined, { signal })).events
  const inherited = authority.inheritedEventCount
  const file = await open(source.path, 'r')
  let bytes: Buffer
  try { bytes = await readBytes(file, size, 0, signal) }
  finally { await file.close() }
  const index: HistoryFrameIndex = { stamp: source.ticket.sourceStamp, lineage: source.lineage, inherited,
    torn: false, through: -1, turns: [], frames: [], bytes: 0 }
  let nextSeq = 0, previous = source.lineage
  async function add(offset: number, raw: Buffer, decoded: Buffer): Promise<void> {
    if (!raw.length || raw.length > MAX_FRAME_BYTES || !decoded.length || decoded.length > MAX_FRAME_BYTES || decoded.at(-1) !== 10) {
      throw new FrameIndexUnavailable('A stored frame is not independently readable within the budget')
    }
    const start = nextSeq
    let startLine = 0
    for (let newline = decoded.indexOf(10); newline >= 0; newline = decoded.indexOf(10, startLine)) {
      const row: unknown = JSON.parse(decoded.subarray(startLine, newline).toString('utf8'))
      startLine = newline + 1
      const expected = log[nextSeq]
      if (!expected || typeof row !== 'object' || row === null || !('seq' in row) || row.seq !== nextSeq
        || !('type' in row) || row.type !== expected.type) throw new FrameIndexUnavailable('Frame rows disagree with the validated log')
      if (expected.type === 'turn/start') index.turns.push(nextSeq)
      nextSeq++
    }
    const last = nextSeq - 1, checksum = hash(raw)
    previous = hash(`${previous}:${checksum}:${start}:${last}`)
    index.frames.push([offset, raw.length, start, last, checksum, previous, decoded.length])
    await scheduler.yield()
    signal.throwIfAborted()
  }
  if (source.compression === 'zstd') {
    const { frames, tornStart } = scanZstdFrames(bytes)
    if (!frames.length) throw new FrameIndexUnavailable('No complete header frame')
    index.torn = tornStart !== undefined
    for (const frame of frames.slice(1)) {
      const raw = bytes.subarray(frame.start, frame.end)
      if (raw.length > MAX_FRAME_BYTES) throw new FrameIndexUnavailable('Legacy compressed frame exceeds the range budget')
      await add(frame.start, raw, await plain(source, raw))
    }
  } else {
    let offset = bytes.indexOf(10) + 1
    if (!offset) throw new FrameIndexUnavailable('No complete header row')
    // A complete line is the raw encoding's append-stable frame.
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset)
      if (end < 0) { index.torn = true; break }
      const row = bytes.subarray(offset, end + 1)
      await add(offset, row, row)
      offset = end + 1
    }
  }
  if ((!index.torn && nextSeq !== log.length) || inherited > nextSeq) throw new FrameIndexUnavailable('The indexed prefix is incomplete')
  index.through = nextSeq - 1
  if (!await source.ticket.verify({ signal })) return
  if (checkpoint !== undefined) index.checkpoint = checkpoint({
    meta: source.ticket.snapshot.header, inheritedEventCount: inherited, events: log.slice(0, nextSeq),
  })
  index.bytes = Buffer.byteLength(JSON.stringify(index))
  if (index.bytes > MAX_INDEX_BYTES && index.checkpoint !== undefined) {
    delete index.checkpoint
    index.bytes = Buffer.byteLength(JSON.stringify(index))
  }
  if (index.bytes > MAX_INDEX_BYTES) throw new FrameIndexUnavailable('Frame index exceeds the memory budget')
  return index
}

/**
 * Read the latest bounded segments at an exact append-stable cut. No body bytes outside selected frames are read.
 * @param source - selected file, identity and ticket.
 * @param index - matching validated index.
 * @param request - range and optional proof for a previous cut.
 * @param signal - caller cancellation.
 * @returns events and cut, or undefined when the previous prefix no longer matches.
 */
export async function readIndexedWindow(
  source: HistoryIndexSource, index: HistoryFrameIndex, request: SessionHistoryWindowRequest, signal?: AbortSignal,
) {
  if (request.beforeSeq !== undefined && (!Number.isSafeInteger(request.beforeSeq) || request.beforeSeq < 0)) return undefined
  if (request.latestTurns !== 1 && request.latestTurns !== 2) return undefined
  const throughSeq = request.throughSeq ?? index.through
  const throughFrame = throughSeq === -1 ? undefined : index.frames.find(frame => frame[3] === throughSeq)
  const prefix = throughSeq === -1 ? index.lineage : throughFrame?.[5]
  if (prefix === undefined || (request.prefix !== undefined && prefix !== request.prefix)) return undefined
  const end = Math.min(throughSeq + 1, request.beforeSeq ?? throughSeq + 1)
  const starts = index.turns.filter(turn => turn < end)
  let firstSeq = Math.max(starts[starts.length - request.latestTurns] ?? 0, end - MAX_WINDOW_EVENTS)
  const intersects: Frame[] = []
  let expanded = 0
  for (let n = index.frames.length - 1; n >= 0; n--) {
    const frame = index.frames[n]
    if (!frame || frame[2] >= end) continue
    if (frame[3] < firstSeq || frame[6] + expanded > MAX_WINDOW_PLAIN_BYTES) break
    intersects.push(frame)
    expanded += frame[6]
  }
  if (intersects.length === 0 && end > 0) throw new FrameIndexUnavailable('No bounded frame can cover the last event')
  if (intersects.length > 0) firstSeq = Math.max(firstSeq, intersects.at(-1)?.[2] ?? firstSeq)
  const events: SessionEvent[] = []
  let diskBytes = 0, decodedBytes = 0, frames = 0
  const counters = { reads: 0 }
  if (intersects.length > 0) {
    const file = await open(source.path, 'r')
    try {
      for (const [offset, size, lo, hi, checksum, , plainSize] of intersects.reverse()) {
        const bytes = await readBytes(file, size, offset, signal, counters)
        diskBytes += bytes.length
        if (hash(bytes) !== checksum) throw new FrameIndexUnavailable('The indexed frame changed')
        const decoded = await plain(source, bytes)
        decodedBytes += decoded.length
        frames++
        if (decoded.length !== plainSize || decoded.at(-1) !== 10) throw new FrameIndexUnavailable('Frame shape changed')
        const rows = decoded.toString('utf8').trimEnd().split('\n').map((line, index) => {
          const row = JSON.parse(line) as SessionEvent
          if (row.sourceEventSeqs === undefined) return row
          return { ...row, sourceEventSeqs: decodeSeqRanges(row.sourceEventSeqs, lo + index) }
        })
        assertContiguous(source.ticket.snapshot.header.id, rows, lo)
        if (rows.length !== hi - lo + 1) throw new FrameIndexUnavailable('Frame sequence interval changed')
        validateStoredEvents(source.ticket.snapshot.header, rows)
        for (const row of rows) if (row.seq >= firstSeq && row.seq < end) events.push(row)
        await scheduler.yield()
        signal?.throwIfAborted()
      }
    } finally { await file.close() }
  }
  if (!await source.ticket.verify(signal === undefined ? undefined : { signal })) return undefined
  return { kind: 'ready' as const, header: source.ticket.snapshot.header, inheritedEventCount: index.inherited,
    throughSeq: throughSeq === -1 ? -1 as const : SessionSeq(throughSeq), firstSeq, events, prefix, torn: index.torn,
    sourceStamp: index.stamp, ...(index.checkpoint === undefined || throughSeq !== index.through ? {} : { checkpoint: index.checkpoint }),
    metrics: { diskBytes, decodedBytes, frames, positionedReads: counters.reads, indexBytes: 0, indexReads: 0 },
  }
}
