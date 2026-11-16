import { defaultUiText, type UiText } from './copy.ts'
import React from 'react'

type Route = { provider: string; model: string; effort?: string; reasoningEffort?: string }
export function ModelBadge({ actual, assigned, changed, ui = defaultUiText }: { actual?: Route; assigned?: Route; changed?: boolean; ui?: UiText }) {
  if (!actual) return <span className="at-muted">{ui('noRequest')}</span>
  const label = `${actual.provider} / ${actual.model}${actual.effort || actual.reasoningEffort ? ` · ${actual.effort ?? actual.reasoningEffort}` : ''}`
  return <details className="at-model-badge" data-changed={changed || undefined}><summary title={label} aria-label={`${ui('actualModel')}: ${label}`}>{actual.model}</summary><div className="at-model-detail"><span>{ui('actualModel')}</span><strong>{label}</strong><span>{ui('assignedModel')}</span><strong>{assigned ? `${assigned.provider} / ${assigned.model}` : ui('notRecorded')}</strong></div></details>
}
