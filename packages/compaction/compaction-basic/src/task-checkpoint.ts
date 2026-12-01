/** Host-accepted card preparation and byte-exact summary framing. */
import { createHash, randomUUID } from 'node:crypto'
import { CompactionId, TaskCheckpointRequiredError } from '@deepseek-ai/dsh-compaction'
import type { AcceptedTaskCheckpoint, CheckpointProvider } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { frameSummary } from './summarizer.ts'

/** Prepared once before prune and shared by this operation's summary retries. */
export interface PreparedTaskCheckpoint {
  readonly card: AcceptedTaskCheckpoint
  readonly signal: AbortSignal
  readonly packageBudgetTokens: number
  readonly requestBudgetTokens: number
  /** Reject new messages or rewrites before the first surface operation. */
  assertPreparedSurface(): void
  /** Recheck the accepted revision and digest without making a maintenance request. */
  revalidate(): Promise<void>
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Obtain and verify the accepted card for the current surface.
 * @param provider - optional trusted Host service.
 * @param session - owner of the surface to be changed.
 * @param budget - card bytes, framed checkpoint tokens, and complete request tokens.
 * @param signal - live cancellation, when supplied by the caller.
 * @returns an immutable card and its read-only revalidation callback.
 */
export async function prepareTaskCheckpoint(
  provider: CheckpointProvider | undefined,
  session: Session,
  budget: { bytes: number; packageTokens: number; requestTokens: number },
  signal: AbortSignal = new AbortController().signal,
): Promise<PreparedTaskCheckpoint> {
  signal.throwIfAborted()
  if (provider === undefined) {
    throw new TaskCheckpointRequiredError('Compaction paused: the task checkpoint provider is not available. Restore the provider and retry.')
  }
  const throughSeq = SessionSeq(Math.max(0, session.seq - 1))
  const generation = session.surface.contentGeneration
  const nodeCount = session.surface.nodes.length
  const assertPreparedSurface = (): void => {
    if (generation !== session.surface.contentGeneration || nodeCount !== session.surface.nodes.length) {
      throw new TaskCheckpointRequiredError('Compaction paused: the history changed while preparing the task card. Update the task card and retry.')
    }
  }
  let card: AcceptedTaskCheckpoint
  try {
    card = Object.freeze({ ...await provider.prepare(session.id, throughSeq, CompactionId(randomUUID()), signal) })
  } catch (error: unknown) {
    signal.throwIfAborted()
    if (error instanceof TaskCheckpointRequiredError) throw error
    throw new TaskCheckpointRequiredError('Compaction paused: no confirmed task card covers current work. Update the task card and retry.', error)
  }
  signal.throwIfAborted()
  assertPreparedSurface()
  if (card.owner !== session.id || card.throughSeq !== throughSeq) {
    throw new TaskCheckpointRequiredError('Compaction paused: the accepted card does not cover the current work. Update the task card and retry.')
  }
  const bytes = Buffer.from(card.rawText, 'utf8')
  if (bytes.length > budget.bytes) {
    throw new TaskCheckpointRequiredError(`Compaction paused: the task card is ${bytes.length} UTF-8 bytes (limit ${budget.bytes}). Move details to artifact files, update the card, and retry.`)
  }
  if (!Number.isSafeInteger(card.revision) || card.revision < 0 || bytes.length === 0
    || bytes.toString('utf8') !== card.rawText || bytes.length !== card.bytes || hash(bytes) !== card.digest) {
    throw new TaskCheckpointRequiredError('Compaction paused: the task card bytes do not match the accepted snapshot. Verify the card and retry.')
  }
  return {
    card,
    signal,
    packageBudgetTokens: budget.packageTokens,
    requestBudgetTokens: budget.requestTokens,
    assertPreparedSurface,
    async revalidate() {
      signal.throwIfAborted()
      let current: boolean
      try {
        current = await provider.revalidate(card, signal)
      } catch (error: unknown) {
        signal.throwIfAborted()
        throw new TaskCheckpointRequiredError('Compaction paused: the accepted task card could not be verified. Verify the card and retry.', error)
      }
      signal.throwIfAborted()
      if (!current) throw new TaskCheckpointRequiredError('Compaction paused: the accepted task card changed. Retry from the latest card.')
    },
  }
}

/**
 * Build a length-delimited raw card block and supplemental summary.
 * @param card - accepted card whose bytes must appear unchanged.
 * @param supplement - generated summary content, distinct from the card.
 * @returns final pack for the summary record and replacement user message.
 */
export function frameTaskCheckpoint(card: AcceptedTaskCheckpoint, supplement: readonly ContentBlock[]): ContentBlock[] {
  const { owner, revision, digest, bytes, throughSeq, rawText } = card
  return frameSummary([
    { type: 'text', text: `原文任务卡 / Verbatim task card (UTF-8 length applies to the next text block only)\n${JSON.stringify({ owner, revision, digest, bytes, throughSeq })}` },
    { type: 'text', text: rawText },
    { type: 'text', text: '补充摘要 / Supplemental summary' },
    ...supplement,
  ], true)
}

/**
 * Verify the card contained in the final framed content, not just the provider response.
 * @param pack - complete summary record or replacement message content.
 * @param card - frozen acceptance coordinates and original text.
 * @throws when the packed card no longer matches its accepted UTF-8 bytes.
 */
export function assertPackedTaskCheckpoint(pack: readonly ContentBlock[], card: AcceptedTaskCheckpoint): void {
  // frameSummary contributes one preamble block; the task-card header precedes the raw text.
  const block = pack[2]
  const bytes = block?.type === 'text' ? Buffer.from(block.text, 'utf8') : undefined
  if (bytes === undefined || bytes.length !== card.bytes || hash(bytes) !== card.digest) {
    throw new TaskCheckpointRequiredError('Compaction paused: the final checkpoint failed its task card byte check. Retry compaction.')
  }
}
