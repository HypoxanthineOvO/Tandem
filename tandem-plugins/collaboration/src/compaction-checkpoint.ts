/** Read-only adapter from confirmed collaboration card receipts to compaction. */
import { createHash } from 'node:crypto'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'

/** Only returned after card-file bytes and the durable accepted snapshot agree. */
export interface AcceptedCompactionCard {
  readonly owner: SessionId
  readonly revision: number
  readonly digest: string
  readonly coveredThroughSeq: SessionSeq
  readonly rawBytes: Uint8Array
}

type ReadAccepted = (owner: SessionId, throughSeq: SessionSeq, signal: AbortSignal) => Promise<AcceptedCompactionCard | undefined>

/**
 * Adapt the Host's trusted accepted-card read. This fallback never runs a model,
 * attempts CAS, treats a previous write as current, or reads a caller-supplied path.
 * @param readAccepted - reads this owner only and certifies coverage of the requested boundary.
 * @param missing - optional recovery instruction for an uncovered owner; not used on revalidation.
 * @returns a provider structurally compatible with the core compaction service.
 */
export function createCompactionCheckpointProvider(readAccepted: ReadAccepted, missing?: (owner: SessionId, throughSeq: SessionSeq) => Error | undefined) {
  const read = async (owner: SessionId, throughSeq: SessionSeq, signal: AbortSignal) => {
    signal.throwIfAborted()
    const accepted = await readAccepted(owner, throughSeq, signal)
    signal.throwIfAborted()
    if (accepted === undefined || accepted.owner !== owner || accepted.coveredThroughSeq < throughSeq) return undefined
    const { rawBytes, revision, digest } = accepted
    if (createHash('sha256').update(rawBytes).digest('hex') !== digest) return undefined
    // Re-encoding must preserve even a literal UTF-8 BOM, if the accepted file had one.
    const rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes)
    return { owner, throughSeq, revision, digest, bytes: rawBytes.byteLength, rawText }
  }
  return {
    async prepare(owner: SessionId, throughSeq: SessionSeq, _operationId: string, signal: AbortSignal) {
      const card = await read(owner, throughSeq, signal)
      if (card === undefined) throw missing?.(owner, throughSeq) ?? new Error('Current work is not covered by an accepted task card')
      return card
    },
    async revalidate(checkpoint: { readonly owner: SessionId; readonly throughSeq: SessionSeq; readonly revision: number; readonly digest: string; readonly bytes: number }, signal: AbortSignal) {
      const current = await read(checkpoint.owner, checkpoint.throughSeq, signal)
      return current !== undefined && current.revision === checkpoint.revision
        && current.digest === checkpoint.digest && current.bytes === checkpoint.bytes
    },
  }
}
