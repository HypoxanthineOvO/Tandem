import type { ModelSelection } from './model-catalog.js';

/** Reconcile an accepted selection without waiting for the shared WebSocket. */
export interface SelectionProjectionReply {
  ok: boolean;
  value?: { kind: string; asOfSeq?: number; values: Record<string, unknown> } | null;
}
export interface SelectionFrame { type: 'projection'; sessionId: string; key: 'modelSelection'; value: unknown; seq: number }
export async function refreshModelSelection(sessionId: string, read: () => Promise<SelectionProjectionReply>, accept: (frame: SelectionFrame) => void): Promise<void> {
  const result = await read();
  if (!result.ok || result.value?.kind !== 'sequenced' || !Number.isSafeInteger(result.value.asOfSeq) || result.value.values.modelSelection === undefined) throw new Error('selectionSyncFailed');
  accept({ type: 'projection', sessionId, key: 'modelSelection', value: result.value.values.modelSelection, seq: result.value.asOfSeq! });
}
export class ModelSelectionReconciler {
  private generation = 0;
  private lastSequence = -1;
  private accepted: { generation: number; selection: ModelSelection; afterSequence: number } | null = null;

  current(projected: ModelSelection | null): ModelSelection | null { return this.accepted?.selection ?? projected; }
  currentGeneration(): number { return this.generation; }

  accept(selection: ModelSelection): number {
    const generation = ++this.generation;
    this.accepted = { generation, selection, afterSequence: this.lastSequence };
    return generation;
  }

  applyProjection(generation: number, frame: SelectionFrame): boolean {
    if (generation !== this.generation || frame.seq <= this.lastSequence) return false;
    if (this.accepted?.generation === generation && frame.seq <= this.accepted.afterSequence) return false;
    this.lastSequence = frame.seq;
    if (this.accepted?.generation === generation) this.accepted = null;
    return true;
  }
}

export async function selectWithReadback<T extends { ok: boolean }>(select: () => Promise<T>, refresh: (generation: number) => Promise<void>, afterAccepted?: () => Promise<void>, markAccepted?: () => number): Promise<T> {
  const result = await select();
  if (result.ok) {
    const generation = markAccepted?.() ?? 0;
    void refresh(generation).catch(() => {});
    if (afterAccepted) void afterAccepted().catch(() => {});
  }
  return result;
}
