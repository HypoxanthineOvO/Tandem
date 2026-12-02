/**
 * The diff tab: one change opened from the changes tab, like VSCode's diff
 * editor. A worktree ref loads the file's unified diff (`git diff`, staged or
 * not; untracked files — which git diff never covers — render as a full-file
 * addition from their content), a commit ref loads the commit's full patch
 * (`git.show`-style). The header carries a refresh button because the tab
 * stays mounted while the changes tab's staging/discard operations change the
 * very content it shows. Loading IS the shared `useGitDiffTarget` hook (the
 * changes tab's inline preview runs the same one, so the staged-side and
 * untracked fallbacks and the per-file fold cache cannot drift apart);
 * rendering goes through the shared {@link DiffFiles} renderer.
 */
import { useMemo } from 'react'
import { IconChevronLeftOutlineRegular, IconRefreshOutlineRegular, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionScope } from './api.ts'
import type { SidebarDiffRef } from './state.ts'
import { DiffFiles } from './diff/DiffFiles.tsx'
import { useGitDiffTarget } from './diff/use-git-diff.ts'
import { t } from './locales.ts'
import css from './sidebar.module.css'

export function DiffTab(props: {
  sessionId: string
  cwd: string | undefined
  diff: SidebarDiffRef
  /** Open the changed file's current content (spec 04 §3.4 "diff / content"). */
  onOpenContent?: (absolutePath: string) => void
  /** Return to the Files page with the changed file selected (P2-17). */
  onBack?: (absolutePath: string) => void
}) {
  const { sessionId, cwd, diff } = props
  const contentPath = diff.kind !== 'worktree' ? undefined
    : diff.repoRoot !== undefined ? `${diff.repoRoot}/${diff.path}` : cwd !== undefined ? `${cwd}/${diff.path}` : undefined
  const scope = useMemo<SessionScope>(() => ({ sessionId, cwd }), [sessionId, cwd])
  const { loading, error, diffText, untracked, refresh, resolveFold } = useGitDiffTarget(diff, scope)

  return (
    <div className={css.gitDiffTab}>
      <div className={css.gitDiffTabHeader}>
        {props.onBack !== undefined && contentPath !== undefined && (
          <button type="button" className={css.iconButton} data-diff-back aria-label={t('backToFiles')} title={t('backToFiles')} onClick={() => { props.onBack?.(contentPath) }}>
            <IconChevronLeftOutlineRegular size={14} />
          </button>
        )}
        <span className={css.gitDiffTabTitle} title={diff.kind === 'worktree' ? diff.path : `${diff.hash} ${diff.subject}`}>
          {diff.kind === 'worktree' ? diff.path : `${diff.hash} ${diff.subject}`}
        </span>
        {props.onOpenContent !== undefined && contentPath !== undefined && (
          <SegmentedControl
            id={`diff-view-${diff.kind === 'worktree' ? diff.path : diff.hashFull}`}
            value="diff"
            label={t('diffViewLabel')}
            options={[{ value: 'diff', label: t('diffViewDiff') }, { value: 'content', label: t('diffViewContent') }]}
            onChange={(next) => { if (next === 'content') props.onOpenContent?.(contentPath) }}
          />
        )}
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('refresh')}
          title={t('refresh')}
          onClick={refresh}
        >
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>
      {loading && <div className={css.gitPlaceholder}>{t('loading')}</div>}
      {!loading && error !== null && <div className={css.gitError}>{t('diffLoadError')}: {error}</div>}
      {!loading && error === null && diffText !== null && (
        <>
          {untracked !== undefined
            ? <DiffFiles diff="" untrackedPath={diff.kind === 'worktree' ? diff.path : ''} untrackedContent={untracked} />
            : <DiffFiles diff={diffText} resolveFold={resolveFold} />}
          {diffText === '' && untracked === undefined && (
            <div className={css.gitEmpty}>{t('diffEmpty')}</div>
          )}
        </>
      )}
    </div>
  )
}
