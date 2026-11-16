/** Fold only the caller-supplied OWN session suffix, using native token-meter settlement semantics. */
export interface OwnTokenUsage { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
interface UsageEvent { type: string; data?: unknown }
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function sampleOf(event: UsageEvent, data: Record<string, unknown>): OwnTokenUsage | undefined {
  let sample: unknown;
  if (event.type === 'assistant/message' && data.usage !== undefined) sample = data.usage;
  else if (Array.isArray(data.stream)) {
    for (let index = data.stream.length - 1; index >= 0; index--) {
      const record = object(data.stream[index]);
      const chunk = object(record.chunk);
      if (record.type === 'chunk' && chunk.type === 'usage') { sample = chunk.usage; break; }
    }
  }
  if (sample === undefined) return undefined;
  const usage = object(sample);
  const result = { uncachedInputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0 };
  if (!Object.values(result).every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid usage sample');
  return result as OwnTokenUsage;
}
/**
 * Provider-reported disjoint token buckets, not estimated billable money.
 * Matches dsh-token-meter 0.2.1-rc.2 tokenUsageProjectionDefinition: same-step
 * settlements replace one another until llm/retry-started closes that slot.
 * Undefined means no valid accounting is available, never an invented zero.
 */
export function summarizeOwnUsage(events: readonly UsageEvent[]): OwnTokenUsage | undefined {
  let totals: OwnTokenUsage = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let last: { turn: number; step: number; buckets: OwnTokenUsage } | undefined;
  let known = false;
  try {
    for (const event of events) {
      const data = object(event.data);
      if (event.type === 'llm/retry-started') {
        if (last && last.turn === data.turn && last.step === data.step) last = undefined;
        continue;
      }
      if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue;
      const buckets = sampleOf(event, data);
      if (!buckets) continue;
      const { turn, step } = data;
      if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0 || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) return undefined;
      const previous = last?.turn === turn && last.step === step ? last.buckets : undefined;
      const next = { ...totals };
      for (const key of Object.keys(totals) as (keyof OwnTokenUsage)[]) {
        next[key] = totals[key] - (previous?.[key] ?? 0) + buckets[key];
        if (!Number.isSafeInteger(next[key]) || next[key] < 0) return undefined;
      }
      totals = next; last = { turn, step, buckets }; known = true;
    }
  } catch { return undefined; }
  return known ? totals : undefined;
}
