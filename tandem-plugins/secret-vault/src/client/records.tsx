/** Audit and denial records view: non-secret rows only, filtered by kind. */
import { createElement, type ReactNode } from 'react'
import { useSnapshot, useT, useVault } from './react.ts'
import { Button } from './primitives.tsx'
import { IconRight } from './icons.tsx'
import { auditKindText, auditRowText, errorText } from './labels.ts'
import type { RecordFilter } from './controller.ts'

const FILTERS: readonly { value: RecordFilter; label: string }[] = [
  { value: 'all', label: 'recordsFilterAll' },
  { value: 'use', label: 'recordsKindUse' },
  { value: 'denial', label: 'recordsKindDenial' },
  { value: 'policy', label: 'recordsKindPolicy' },
]

/** Full-panel audit view with a back action. */
export function RecordsView({ now }: { readonly now: Date }): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const snapshot = useSnapshot()
  const rows = [...snapshot.audit, ...snapshot.denials]
    .filter(event => {
      if (snapshot.recordFilter === 'all') return true
      if (snapshot.recordFilter === 'denial') return event.kind === 'denial'
      if (snapshot.recordFilter === 'use') return event.kind === 'use' || event.kind === 'program.read' || event.kind === 'program.write'
      return event.kind === 'policy.changed' || event.kind === 'vault.state'
    })
    .sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
  return createElement('div', { 'data-secret-vault': '', style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    createElement('div', { className: 'sv-head' },
      createElement(Button, { small: true, tone: 'ghost', onClick: () => controller.setView('list') }, createElement(IconRight, { size: 12 }), t.t('recordsBack')),
      createElement('span', { className: 'sv-head-title' }, t.t('recordsHeading')),
      createElement('span', { className: 'sv-grow' })),
    createElement('div', { className: 'sv-body' },
      createElement('div', { className: 'sv-chips' }, FILTERS.map(filter => createElement('button', {
        key: filter.value, type: 'button', className: `sv-chipbtn${snapshot.recordFilter === filter.value ? ' on' : ''}`,
        onClick: () => controller.setRecordFilter(filter.value),
      }, t.t(filter.label)))),
      createElement('div', { className: 'sv-card' },
        rows.length === 0
          ? createElement('div', { className: 'sv-row' }, createElement('span', { className: 'sv-hint' }, t.t('recordsEmpty')))
          : rows.map(event => createElement('div', { className: 'sv-row', key: event.eventId, 'data-audit': event.eventId },
            createElement('div', { className: 'sv-main' },
              createElement('div', { className: 'sv-name' }, auditRowText(t, event, snapshot.entries, now)),
              createElement('div', { className: 'sv-meta' },
                auditKindText(t, event.kind),
                ' · ',
                errorText(t, event.resultCode === 'OK' ? 'UNKNOWN' : event.resultCode),
                event.acknowledged === true ? ` · ${t.t('seen')}` : '')),
            event.kind === 'denial' && event.acknowledged !== true
              ? createElement(Button, { small: true, tone: 'ghost', onClick: () => { void controller.acknowledgeDenials([event.eventId]) } }, t.t('acknowledge'))
              : null)))))
}
