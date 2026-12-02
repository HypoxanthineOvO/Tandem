import { UsageError, type UsageSnapshot } from './usage.js';

/** Read actual upstream model quota; never synthesize absent percentages or subscription tiers. */
export async function readAntigravityUsage(token: string, projectId: string | undefined, request: typeof fetch, signal?: AbortSignal, userAgent = 'antigravity/2.23.0 linux/amd64'): Promise<UsageSnapshot> {
  if (!projectId) throw new Error('Antigravity project is unavailable.');
  const call = async (method: string, payload: unknown) => {
    const response = await request(`https://daily-cloudcode-pa.googleapis.com/v1internal:${method}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': userAgent }, body: JSON.stringify(payload), signal,
    });
    if (!response.ok) throw new UsageError(response.status);
    return await response.json() as Record<string, any>;
  };
  const models = await call('fetchAvailableModels', { project: projectId });
  let plan: string | undefined;
  try {
    const tier = await call('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY', ideVersion: '2.23.0', ideName: 'antigravity' } });
    const raw = tier.paidTier?.id ?? tier.currentTier?.id;
    if (typeof raw === 'string') plan = /free|starter/i.test(raw) ? 'Starter / Free' : /ultra/i.test(raw) ? 'Ultra' : /pro/i.test(raw) ? 'Pro' : undefined;
  } catch { signal?.throwIfAborted(); /* Missing tier does not invalidate an independently obtained quota. */ }
  const windows: UsageSnapshot['windows'] = [];
  const reported = models.models && typeof models.models === 'object' && !Array.isArray(models.models) ? models.models : {};
  for (const [id, value] of Object.entries(reported)) {
    const quota = value && typeof value === 'object' ? (value as Record<string, any>).quotaInfo : undefined;
    const remaining = quota?.remainingFraction;
    const reset = typeof quota?.resetTime === 'string' ? Date.parse(quota.resetTime) : NaN;
    if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 0 && remaining <= 1)
      windows.push({ label: id, modelIds: [id], usedPercent: (1 - remaining) * 100, ...(Number.isFinite(reset) ? { resetsAt: reset } : {}) });
  }
  return { state: windows.length ? 'ready' : 'unavailable', checkedAt: Date.now(), plan, windows, ...(!windows.length ? { detail: 'usageNotReported' } : {}) };
}
