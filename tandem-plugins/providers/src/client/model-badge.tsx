import React, { useState } from 'react';
import { Disclosure } from '@deepseek-ai/dsh-client-ui-primitives';
import type { RouteTarget } from '../route-events-contract.js';
import { routeLabel } from './route-visibility-data.js';
import { displayIdentity } from './model-catalog.js';

/** Model-only badge text; the accessible label retains provider, account and effort. */
export function compactModelLabel(route: RouteTarget): string {
  const identity = displayIdentity(route.provider, route.model);
  const gpt = /^gpt-(\d+(?:-\d+)?)-(sol|terra|astra|luna)$/.exec(identity.id);
  if (gpt) return `${gpt[2]![0]!.toUpperCase()}${gpt[2]!.slice(1)} ${gpt[1]!.replace('-', '.')}`;
  return identity.name;
}

/** A compact, keyboard-accessible actual-model marker with optional source details. */
export function ModelBadge({ actual, assigned, changed, t }: { actual?: RouteTarget; assigned?: RouteTarget; changed?: boolean; t(key: string): string }) {
  if (!actual) return <span className="vsp-model-unstarted">{t('notStartedShort')}</span>;
  const label = `${t('actualModel')}: ${routeLabel(actual)}`;
  const [open, setOpen] = useState(false);
  return <Disclosure
    className="vsp-model-chip"
    rowClassName="vsp-disclosure-row"
    open={open}
    onOpenChange={setOpen}
    icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4"/></svg>}
    label={<span title={label} aria-label={label} data-model-chip-label>{compactModelLabel(actual)}</span>}
  >
    <div className="vsp-model-chip-detail" data-changed={changed || undefined}><span>{t('actualModel')}</span><strong>{routeLabel(actual)}</strong><span>{t('assignedModel')}</span><strong>{assigned ? routeLabel(assigned) : t('assignedUnknown')}</strong></div>
  </Disclosure>;
}
