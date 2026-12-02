import type { Session } from '@deepseek-ai/dsh-session';
import type { RuntimeSourceView, ModelRouting } from './console-v3-contract.js';
import { appendDispatchReceipt, type DispatchReceipt } from './dispatch-receipts.js';
import { appendFallbackNotice } from './fallback-notice.js';
import { identifyModel } from './model-routing.js';
import type { PolicySession } from './policy-session.js';
import type { PolicyRouteEvent } from './route-events-contract.js';

/** Active sources require dispatch; takeover notices require the matching attempt's first output. */
export function createRouteExecutionState(routingOf: () => ModelRouting, flushNotice: (session: Session) => void) {
  const currentSources = new WeakMap<PolicySession, RuntimeSourceView & { attemptId: string }>();
  const plannedSources = new WeakMap<PolicySession, { event: PolicyRouteEvent; role?: string; returnAt: number | null }>();
  function matchingPlan(session: PolicySession, receipt: DispatchReceipt) {
    const plan = plannedSources.get(session);
    return plan && receipt.logicalRequestId === `${session.id}:${plan.event.turn}:${plan.event.step}`
      && receipt.route.provider === plan.event.actual.provider && receipt.route.model === plan.event.actual.model ? plan : undefined;
  }
  return {
    plan(session: PolicySession, event: PolicyRouteEvent, role: string | undefined, returnAt: number | null) {
      plannedSources.set(session, { event, role, returnAt });
    },
    current(session: PolicySession): RuntimeSourceView | undefined {
      const view = currentSources.get(session);
      if (!view) return undefined;
      const { attemptId: _attemptId, ...fields } = view;
      return fields;
    },
    observe(session: Session, receipt: DispatchReceipt) {
    if (receipt.phase === 'terminal' && currentSources.get(session)?.attemptId === receipt.attemptId) currentSources.delete(session);
    appendDispatchReceipt(session, receipt);
    const plan = matchingPlan(session, receipt);
    if (!plan) return;
    if (receipt.phase === 'dispatch') {
      const routing = routingOf();
      const identity = identifyModel(routing, receipt.route);
      if (!identity) return;
      const requested = identifyModel(routing, plan.event.requested);
      const fallback = receipt.route.provider !== plan.event.requested.provider || receipt.route.model !== plan.event.requested.model;
      currentSources.set(session, { attemptId: receipt.attemptId, sessionId: session.id, role: plan.role,
        source: identity.source, provider: receipt.route.provider, model: receipt.route.model, modelId: identity.model,
        kind: !fallback ? 'primary' : requested?.model === identity.model ? 'source-fallback' : 'model-fallback', at: receipt.at, returnAt: plan.returnAt });
    }
    if (receipt.phase === 'firstOutput' && receipt.dispatched
      && (!receipt.actual || receipt.route.provider === receipt.actual.provider && receipt.route.model === receipt.actual.model)
      && appendFallbackNotice(session, plan.event)) {
      flushNotice(session);
    }
    },
  };
}
