/**
 * Decision queue: every question addressed to the user, grouped per asking
 * call (sessionId + callId). Each question is answered and SAVED on its own
 * (`stageAnswer`, durable — single or multiple choice, a free-text answer
 * when allowed, or an explicit skip); a reload re-fills saved answers from the
 * snapshot's `staged` rows and only unsaved questions stay editable. Once
 * every pending question is saved, the call is submitted ONCE
 * (`answerQuestions`, with the rendered `expectedRevision`). Results carry the
 * call's real rows; conflicts and repeated submits show the ACCEPTED answers,
 * never the local draft (方案 §6). After submit: 已提交 (`answer-queued`) →
 * 已送达 (`answered`).
 */
import { useMemo, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locales.ts'
import type { CollabActionResult, CollabActions, CollabAnswerInput, CollabNode, CollabQuestion, CollabSnapshot } from './collab-snapshot.ts'
import { isPendingQuestion, questionBatches, type CollabQuestionBatch } from './collab-model.ts'
import { nodeTitle, questionStatusLabel, relativeTime } from './labels.ts'
import css from './collab.module.css'

/** The "等你决定 N" toggle. */
export function DecisionBadge({ count, open, onToggle }: { count: number; open: boolean; onToggle(): void }): ReactNode {
  return (
    <button
      type="button"
      className={clsx(css.decisionBadge, count === 0 && css.decisionBadgeEmpty)}
      aria-expanded={open}
      data-collab-decisions={count}
      onClick={onToggle}
    >
      {t('collabDecisions')} <b>{count}</b>
      <svg className={clsx(css.foldChevron, open && css.foldChevronOpenDown)} width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
  )
}

export interface DecisionQueueProps {
  snapshot: CollabSnapshot
  now: number
  actions: CollabActions | undefined
  onFocusNode?: (nodeId: string) => void
  /** Only these batches (node detail: one asker). */
  filter?: (batch: CollabQuestionBatch) => boolean
  /** How many settled batches to keep below the pending ones. */
  settledLimit?: number
}

export function DecisionQueue(props: DecisionQueueProps): ReactNode {
  const all = questionBatches(props.snapshot.questions).filter(batch => props.filter?.(batch) ?? true)
  const pending = all.filter(batch => batch.pending)
  const settled = all.filter(batch => !batch.pending).slice(0, props.settledLimit ?? 2)
  return (
    <div className={css.queue} role="region" aria-label={t('collabQueueRegion')} data-collab-queue>
      {pending.length === 0 && <p className={css.queueEmpty}>{t('collabQueueEmpty')}</p>}
      {[...pending, ...settled].map(batch => (
        <QuestionBatchCard key={batch.key} batch={batch} viewerId={props.snapshot.currentSessionId} nodes={props.snapshot.nodes} now={props.now} actions={props.actions} onFocusNode={props.onFocusNode} />
      ))}
    </div>
  )
}

export interface Draft { selected: string[]; custom: string; skipped: boolean }
const EMPTY_DRAFT: Draft = { selected: [], custom: '', skipped: false }

/** Whether a draft answers its question (or skips it explicitly). */
export function draftComplete(question: CollabQuestion, draft: Draft | undefined): boolean {
  if (draft === undefined) return false
  if (draft.skipped) return true
  return draft.selected.length > 0 || (question.allowCustom && draft.custom.trim() !== '')
}

/** Toggle one option in a draft (single choice replaces, multi choice toggles). */
export function toggleOption(question: CollabQuestion, draft: Draft, optionId: string): Draft {
  if (question.multiSelect) {
    const selected = draft.selected.includes(optionId)
      ? draft.selected.filter(id => id !== optionId)
      : [...draft.selected, optionId]
    return { ...draft, selected, skipped: false }
  }
  return { ...draft, selected: draft.selected[0] === optionId ? [] : [optionId], skipped: false }
}

/** The stage payload of one draft. */
export function draftPayload(question: CollabQuestion, draft: Draft): { selected: string[]; custom?: string; skipped?: boolean } {
  if (draft.skipped) return { selected: [], skipped: true }
  const custom = question.allowCustom ? draft.custom.trim() : ''
  return { selected: draft.selected, ...(custom === '' ? {} : { custom }) }
}

/** The submit payload: every pending question's STAGED answer, in order. */
export function stagedAnswers(questions: readonly CollabQuestion[]): CollabAnswerInput[] {
  return questions.map(question => ({
    questionId: question.questionId,
    selected: question.staged?.selected ?? [],
    ...(question.staged?.custom === undefined ? {} : { custom: question.staged.custom }),
    ...(question.staged?.skipped === true ? { skipped: true } : {}),
  }))
}

/** The row to show: a returned row wins unless the snapshot has moved past it. */
function newer(a: CollabQuestion, b: CollabQuestion | undefined): CollabQuestion {
  return b !== undefined && b.revision >= a.revision ? b : a
}

type SubmitState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'accepted' }
  /** `settled`: the Host refused but returned the real rows (conflict / already submitted). */
  | { kind: 'error'; message: string; settled?: boolean }

function errorOf(result: CollabActionResult | unknown): { message: string; settled?: boolean } {
  if (result instanceof Error) return { message: result.message }
  const value = result as CollabActionResult
  return { message: value?.message ?? '', ...(value?.questions !== undefined && value.questions.length > 0 ? { settled: true } : {}) }
}

export function QuestionBatchCard(props: {
  batch: CollabQuestionBatch
  /** The viewing session (stage `sessionId`). */
  viewerId: string
  nodes: Readonly<Record<string, CollabNode>>
  now: number
  actions: CollabActions | undefined
  onFocusNode?: (nodeId: string) => void
  compact?: boolean
}): ReactNode {
  const { batch, nodes, now } = props
  /** Rows returned by stage/submit results; a row wins only while it is newer than the snapshot's. */
  const [returned, setReturned] = useState<Readonly<Record<string, CollabQuestion>>>({})
  const [drafts, setDrafts] = useState<Readonly<Record<string, Draft>>>({})
  /** Saved questions the reader reopened for editing. */
  const [editing, setEditing] = useState<ReadonlySet<string>>(() => new Set())
  const [saving, setSaving] = useState<Readonly<Record<string, 'saving' | { error: string }>>>({})
  const [submit, setSubmit] = useState<SubmitState>({ kind: 'idle' })
  const questions = useMemo(() => batch.questions.map(question => newer(question, returned[question.questionId])), [batch.questions, returned])
  const pendingQuestions = questions.filter(isPendingQuestion)
  const pending = pendingQuestions.length > 0
  const asker = nodes[batch.askerId]
  const origin = batch.originId === undefined ? undefined : nodes[batch.originId]
  const askerName = asker ? nodeTitle(asker) : batch.askerId
  const isSaved = (question: CollabQuestion): boolean => question.staged !== undefined && !editing.has(question.questionId)
  const ready = pending && pendingQuestions.every(isSaved) && Object.values(saving).every(state => state !== 'saving')

  /**
   * Adopt the Host's real rows. `only` limits which local drafts/edits are dropped: a per-question save
   * returns the whole batch, and must not discard an unsaved edit of another question in the same batch.
   */
  const absorb = (result: CollabActionResult, only?: string): void => {
    const rows = result.questions
    if (rows === undefined || rows.length === 0) return
    setReturned((current) => {
      const next = { ...current }
      for (const row of rows) if (row.callId === batch.callId) next[row.questionId] = row
      return next
    })
    // The real rows replace the local view: drop drafts/edits they settle.
    const settled = new Set(rows.filter(row => (only === undefined || row.questionId === only) && (row.staged !== undefined || row.answer !== undefined || !isPendingQuestion(row))).map(row => row.questionId))
    setDrafts(current => Object.fromEntries(Object.entries(current).filter(([id]) => !settled.has(id))))
    setEditing(current => new Set([...current].filter(id => !settled.has(id))))
  }

  const stage = (question: CollabQuestion, draft: Draft): void => {
    if (props.actions === undefined) return
    const id = question.questionId
    setSaving(current => ({ ...current, [id]: 'saving' }))
    if (submit.kind === 'error') setSubmit({ kind: 'idle' })
    props.actions.stageAnswer({
      sessionId: props.viewerId, targetId: batch.askerId, callId: batch.callId, questionId: id,
      ...draftPayload(question, draft), expectedRevision: question.revision,
    }).then((result) => {
      // A closed or already-submitted batch settles every question; a normal save settles only this one.
      const batchClosed = result.questions?.some(row => row.callId === batch.callId && !isPendingQuestion(row)) === true
      absorb(result, batchClosed ? undefined : id)
      if (!result.ok && errorOf(result).settled === true) setSubmit({ kind: 'error', ...errorOf(result) })
      if (result.ok && result.questions === undefined) {
        // A Host that answers without rows: keep the saved answer locally until the snapshot carries it.
        setReturned(current => ({ ...current, [id]: { ...question, revision: result.revision ?? question.revision, staged: draftPayload(question, draft) } }))
        setDrafts(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)))
        setEditing(current => new Set([...current].filter(key => key !== id)))
      }
      setSaving((current) => {
        const next = { ...current }
        if (result.ok || errorOf(result).settled === true) delete next[id]
        else next[id] = { error: errorOf(result).message }
        return next
      })
    }, (error: unknown) => setSaving(current => ({ ...current, [id]: { error: errorOf(error).message } })))
  }

  const onSubmit = (): void => {
    if (!ready || props.actions === undefined || submit.kind === 'submitting') return
    setSubmit({ kind: 'submitting' })
    props.actions.answerQuestions({
      sessionId: batch.sessionId,
      callId: batch.callId,
      answers: stagedAnswers(pendingQuestions),
      expectedRevision: Math.max(...questions.map(question => question.revision)),
    }).then((result) => {
      absorb(result)
      setSubmit(result.ok ? { kind: 'accepted' } : { kind: 'error', ...errorOf(result) })
    }, (error: unknown) => setSubmit({ kind: 'error', ...errorOf(error) }))
  }

  const showForm = pending && submit.kind !== 'accepted'
  const settledNotice = submit.kind === 'error' && submit.settled === true
  return (
    <article className={clsx(css.question, css.batch, !pending && css.questionDone)} aria-label={askerName} data-collab-batch={batch.key}>
      {props.compact !== true && (
        <header className={css.questionHead}>
          <button type="button" className={css.questionWho} onClick={() => props.onFocusNode?.(batch.askerId)} disabled={!props.onFocusNode}>{askerName}</button>
          {origin && <span className={css.questionVia}>{t('collabQueueVia', { role: origin.role?.label ?? '', name: origin.label })}</span>}
          <time className={css.questionTime}>{relativeTime(batch.createdAt, now)}</time>
        </header>
      )}
      {questions.map((question) => {
        const id = question.questionId
        const saved = isSaved(question)
        const state = saving[id]
        return (
          <QuestionItem
            key={question.id}
            question={question}
            draft={drafts[id] ?? EMPTY_DRAFT}
            editable={showForm && isPendingQuestion(question) && !saved}
            saved={saved && isPendingQuestion(question)}
            saving={state === 'saving'}
            error={typeof state === 'object' ? state.error : undefined}
            canSave={props.actions !== undefined}
            onChange={next => setDrafts(current => ({ ...current, [id]: next }))}
            onSave={draft => stage(question, draft)}
            onEdit={showForm ? () => {
              setEditing(current => new Set([...current, id]))
              const staged = question.staged
              if (staged) setDrafts(current => ({ ...current, [id]: { selected: staged.selected, custom: staged.custom ?? '', skipped: staged.skipped === true } }))
            } : undefined}
          />
        )
      })}
      {settledNotice && (
        <p className={clsx(css.statusLine, css['statusLine-error'])} role="alert" data-collab-conflict>
          {t('collabSubmitConflict')}{submit.message ? ` (${submit.message})` : ''}
        </p>
      )}
      {showForm && (
        <div className={css.batchFoot}>
          {!ready && <span className={css.statusLine}>{t('collabQuestionNeedAll')}</span>}
          {submit.kind === 'error' && !settledNotice && <span className={clsx(css.statusLine, css['statusLine-error'])} role="alert">{t('collabSubmitFailed', { message: submit.message })}</span>}
          <Button size="sm" variant="primary" disabled={!ready || props.actions === undefined || submit.kind === 'submitting'} onClick={onSubmit}>
            {submit.kind === 'submitting' ? t('collabQuestionSubmitting') : t('collabQuestionSubmit')}
          </Button>
        </div>
      )}
      {pending && submit.kind === 'accepted' && (
        <p className={clsx(css.statusLine, css['statusLine-ok'])} role="status">{t('collabStatusQueued')}</p>
      )}
    </article>
  )
}

function labelsOf(question: CollabQuestion, value: { selected: string[]; custom?: string }): string {
  const labels = value.selected.map(id => question.options.find(option => option.id === id)?.label ?? id)
  if (value.custom !== undefined && value.custom !== '') labels.push(value.custom)
  return labels.join('、')
}

function QuestionItem(props: {
  question: CollabQuestion
  draft: Draft
  editable: boolean
  saved: boolean
  saving: boolean
  error?: string
  canSave: boolean
  onChange(next: Draft): void
  onSave(draft: Draft): void
  onEdit?: () => void
}): ReactNode {
  const { question, draft } = props
  const answered = question.answer === undefined ? '' : labelsOf(question, question.answer)
  const staged = question.staged
  return (
    <div className={clsx(draft.skipped && css.questionSkipped)} data-collab-question={question.questionId} data-status={question.status} data-saved={props.saved ? 'true' : undefined}>
      <div className={css.questionRow}>
        <p className={css.questionText}>{question.header ? `${question.header} · ` : ''}{question.text}</p>
        <span className={clsx(css.statusPill, css[`statusPill-${question.status}`])}>{questionStatusLabel(question.status)}</span>
      </div>
      {question.context && <p className={css.questionContext}>{question.context}</p>}
      {answered !== '' && <p className={css.questionAnswer}>{t('collabAnswerSummary', { answer: answered })}</p>}
      {props.saved && staged && (
        <p className={css.questionAnswer} data-collab-staged>
          {staged.skipped === true ? t('collabStagedSkipped') : t('collabStagedSummary', { answer: labelsOf(question, staged) })}
          {props.onEdit && <> · <button type="button" className={css.linkButton} onClick={props.onEdit}>{t('collabQuestionEdit')}</button></>}
        </p>
      )}
      {props.editable && (
        <>
          {question.multiSelect && <p className={css.statusLine}>{t('collabQuestionMulti')}</p>}
          {question.options.length > 0 && (
            <div className={css.options} role={question.multiSelect ? 'group' : 'radiogroup'} aria-label={question.text}>
              {question.options.map((option) => {
                const selected = draft.selected.includes(option.id)
                return (
                  <button
                    key={option.id}
                    type="button"
                    role={question.multiSelect ? 'checkbox' : 'radio'}
                    aria-checked={selected}
                    className={clsx(css.option, selected && css.optionSelected)}
                    disabled={draft.skipped || props.saving}
                    onClick={() => props.onChange(toggleOption(question, draft, option.id))}
                  >
                    <span className={clsx(css.optionMark, question.multiSelect && css.optionMarkMulti)} aria-hidden="true" />
                    {option.label}
                    {option.hint && <small>{option.hint}</small>}
                  </button>
                )
              })}
            </div>
          )}
          <div className={css.answerRow}>
            {question.allowCustom && (
              <input
                className={css.answerInput}
                value={draft.custom}
                disabled={draft.skipped || props.saving}
                placeholder={t('collabQuestionCustom')}
                aria-label={t('collabQuestionCustom')}
                onChange={event => props.onChange({ ...draft, custom: event.target.value, skipped: false })}
              />
            )}
            <button
              type="button"
              className={css.linkButton}
              disabled={props.saving || !props.canSave}
              data-collab-skip
              onClick={() => props.onSave({ selected: [], custom: '', skipped: true })}
            >
              {t('collabQuestionSkip')}
            </button>
            <Button
              size="sm"
              variant="outline"
              data-collab-save
              disabled={!draftComplete(question, draft) || props.saving || !props.canSave}
              onClick={() => props.onSave(draft)}
            >
              {props.saving ? t('collabQuestionSaving') : t('collabQuestionSave')}
            </Button>
          </div>
          {props.error !== undefined && <p className={clsx(css.statusLine, css['statusLine-error'])} role="alert">{t('collabStageFailed', { message: props.error })}</p>}
        </>
      )}
    </div>
  )
}
