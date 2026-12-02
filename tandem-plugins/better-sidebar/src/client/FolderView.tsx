/**
 * Read-only, single-level directory browser using the explorer's listing rules.
 *
 * Presentation: one compact toolbar row — up, a path bar, refresh, reveal —
 * above the list. The path bar reads like a file manager's address bar: it
 * starts at the workspace root (or `~`, or the filesystem root outside both),
 * collapses its middle segments behind `…` when the row is too narrow, and
 * turns into an editable path field on a click in its blank area, the edit
 * button or Ctrl/Cmd+L (Enter goes, Esc cancels).
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { api, type FsEntry, type SessionScope } from './api.ts'
import { parentDirectory } from './file-navigation.ts'
import clsx from 'clsx'
import {
  IconChevronRightOutlineRegular, IconEditOutlineRegular, IconEllipsisOutlineRegular, IconFolderCloseRegular,
  IconFolderOpenOutlineRegular, IconRefreshOutlineRegular, Menu, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { VscArrowUp, VscTarget } from 'react-icons/vsc'
import { ExplorerEntryLabel } from './FileTree.tsx'
import { useGitStatus } from './ui/git-status.ts'
import { isWithinWorkspace, resolveSidebarPath } from './paths.ts'
import { markDirectories } from './directory-hints.ts'
import type { BetterSidebarService } from './service.ts'
import { t } from './locales.ts'
import css from './sidebar.module.css'

export function folderBreadcrumbs(path: string): string[] {
  const result = [path]
  while (result.length < 100) {
    const parent = parentDirectory(result[0]!)
    if (parent === result[0]) break
    result.unshift(parent)
  }
  return result
}

/** One path-bar segment: the directory it opens and how it is labelled. */
export interface FolderSegment {
  path: string
  label: string
  kind: 'workspace' | 'home' | 'root' | 'dir'
}

const norm = (value: string): string => value.replace(/\\/g, '/').replace(/(.)\/+$/, '$1')
const HOME = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)$/i

/**
 * The path bar's segments: anchored at the workspace root when the folder is
 * inside it, else at the user's home (`~`), else at the filesystem root.
 */
export function folderTrail(path: string, workspaceRoot?: string): FolderSegment[] {
  const crumbs = folderBreadcrumbs(path)
  const labelOf = (crumb: string): string => norm(crumb).split('/').pop() || crumb
  let start = 0
  let anchor: FolderSegment
  const rootIndex = workspaceRoot !== undefined && workspaceRoot !== '' && isWithinWorkspace(workspaceRoot, path)
    ? crumbs.findIndex(crumb => norm(crumb).toLowerCase() === norm(workspaceRoot).toLowerCase())
    : -1
  if (rootIndex >= 0) {
    start = rootIndex
    anchor = { path: crumbs[rootIndex]!, label: labelOf(crumbs[rootIndex]!), kind: rootIndex === 0 ? 'root' : 'workspace' }
  } else {
    const homeIndex = crumbs.findIndex(crumb => HOME.test(norm(crumb)))
    if (homeIndex >= 0) {
      start = homeIndex
      anchor = { path: crumbs[homeIndex]!, label: '~', kind: 'home' }
    } else {
      const root = norm(crumbs[0]!)
      anchor = { path: crumbs[0]!, label: root === '/' ? '/' : root.replace(/^\/\//, '').replace(/\/$/, ''), kind: 'root' }
    }
  }
  return [anchor, ...crumbs.slice(start + 1).map(crumb => ({ path: crumb, label: labelOf(crumb), kind: 'dir' as const }))]
}

/**
 * Which segment indexes stay visible for a bar `available` px wide: all when
 * they fit, else the anchor, the `…` slot and as many trailing segments as
 * fit (always the current folder). `widths[i]` includes its leading chevron.
 */
export function visibleSegments(widths: readonly number[], available: number, ellipsis: number): { head: number[]; hidden: number[]; tail: number[] } {
  const all = widths.map((_width, index) => index)
  const total = widths.reduce((sum, width) => sum + width, 0)
  if (widths.length <= 2 || available <= 0 || total <= available) return { head: all, hidden: [], tail: [] }
  const last = widths.length - 1
  let used = widths[0]! + ellipsis + widths[last]!
  let first = last
  while (first - 1 > 0 && used + widths[first - 1]! <= available) {
    first -= 1
    used += widths[first]!
  }
  return { head: [0], hidden: all.slice(1, first), tail: all.slice(first) }
}

/** Show friendly filesystem states, never the backend's raw exception text. */
export function pathErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/ENOENT|not found|does not exist/i.test(message)) return t('folderMissing')
  if (/EACCES|EPERM|permission|outside|not allowed|forbidden/i.test(message)) return t('folderDenied')
  return t('folderUnavailable')
}

/** One tooltip-labelled 28px icon button of the toolbar. */
function ToolButton({ label, shortcut, disabled, onClick, children }: {
  label: string; shortcut?: readonly string[]; disabled?: boolean; onClick(): void; children: ReactNode
}): ReactNode {
  return <Tooltip label={label} shortcutKeys={shortcut} side="bottom" portal delayMs={400}>
    <button type="button" className={css.iconButton} aria-label={label} disabled={disabled} onClick={onClick}>{children}</button>
  </Tooltip>
}

/** Segment glyph: the workspace anchor gets the outline folder mark. */
function segmentContent(segment: FolderSegment): ReactNode {
  return <>
    {segment.kind === 'workspace' && <IconFolderCloseRegular size={14} className={css.folderSegmentIcon} />}
    <span className={css.folderSegmentLabel}>{segment.label}</span>
  </>
}

function FolderPathBar({ path, workspaceRoot, scope, onNavigate, onFile, editing, setEditing }: {
  path: string; workspaceRoot?: string; scope: SessionScope
  onNavigate(path: string): void; onFile(path: string): void
  editing: boolean; setEditing(value: boolean): void
}): ReactNode {
  const segments = folderTrail(path, workspaceRoot)
  const barRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<{ widths: number[]; available: number; ellipsis: number }>({ widths: [], available: 0, ellipsis: 0 })
  const [menuOpen, setMenuOpen] = useState(false)
  const signature = segments.map(segment => segment.label).join('\0')

  // Measure each segment (hidden copy, same classes) and the bar's room.
  useLayoutEffect(() => {
    const bar = barRef.current
    const measure = measureRef.current
    if (bar === null || measure === null || editing) return
    const read = (): void => {
      const items = Array.from(measure.children) as HTMLElement[]
      const ellipsis = items.pop()?.offsetWidth ?? 0
      const widths = items.map(item => item.offsetWidth)
      // Reserve the trailing edit button and a little blank click area.
      const available = bar.clientWidth - 40
      setLayout(previous => previous.available === available && previous.ellipsis === ellipsis && previous.widths.join() === widths.join()
        ? previous : { widths, available, ellipsis })
    }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [signature, editing])

  const fits = layout.widths.length === segments.length
  const { head, hidden, tail } = fits ? visibleSegments(layout.widths, layout.available, layout.ellipsis) : { head: segments.map((_s, i) => i), hidden: [], tail: [] }

  if (editing) return <FolderPathInput path={path} scope={scope} onNavigate={onNavigate} onFile={onFile} onDone={() => setEditing(false)} />

  const crumb = (index: number): ReactNode => {
    const segment = segments[index]!
    const current = index === segments.length - 1
    return <span key={segment.path} className={clsx(css.folderSegmentItem, current && css.folderSegmentItemCurrent)}>
      {index > 0 && <IconChevronRightOutlineRegular size={12} className={css.folderSeparator} />}
      <button type="button" className={clsx(css.folderSegment, current && css.folderSegmentCurrent)} title={segment.path}
        aria-current={current ? 'location' : undefined} onClick={() => onNavigate(segment.path)}>{segmentContent(segment)}</button>
    </span>
  }

  return <div ref={barRef} className={css.folderPath} onClick={event => { if (event.target === event.currentTarget) setEditing(true) }}>
    <nav aria-label={t('folderBreadcrumbs')} className={css.folderCrumbs}>
      {head.map(crumb)}
      {hidden.length > 0 && <span className={css.folderSegmentItem}>
        <IconChevronRightOutlineRegular size={12} className={css.folderSeparator} />
        <Menu open={menuOpen} onClose={() => setMenuOpen(false)} portal compact autoFocus
          anchor={<button type="button" className={clsx(css.folderSegment, css.folderEllipsis)} aria-label={t('folderHiddenSegments')} title={t('folderHiddenSegments')}
            aria-expanded={menuOpen} onClick={() => setMenuOpen(open => !open)}><IconEllipsisOutlineRegular size={14} /></button>}
          items={hidden.map(index => ({ id: segments[index]!.path, label: segments[index]!.label, icon: <IconFolderCloseRegular size={14} /> }))}
          onSelect={id => { setMenuOpen(false); onNavigate(id) }} />
      </span>}
      {tail.map(crumb)}
    </nav>
    <button type="button" className={css.folderEditButton} aria-label={t('folderEditPath')} title={`${t('folderEditPath')} (Ctrl/Cmd+L)`}
      onClick={() => setEditing(true)}><IconEditOutlineRegular size={12} /></button>
    {/* Invisible copy for measuring; spans only, so it adds no buttons. */}
    <div ref={measureRef} className={css.folderMeasure} aria-hidden="true">
      {segments.map((segment, index) => <span key={segment.path} className={clsx(css.folderSegmentItem, index === segments.length - 1 && css.folderSegmentItemCurrent)}>
        {index > 0 && <IconChevronRightOutlineRegular size={12} className={css.folderSeparator} />}
        <span className={clsx(css.folderSegment, index === segments.length - 1 && css.folderSegmentCurrent)}>{segmentContent(segment)}</span>
      </span>)}
      <span className={css.folderSegmentItem}>
        <IconChevronRightOutlineRegular size={12} className={css.folderSeparator} />
        <span className={clsx(css.folderSegment, css.folderEllipsis)}><IconEllipsisOutlineRegular size={14} /></span>
      </span>
    </div>
  </div>
}

/** The editable form of the path bar: Enter goes, Esc / blur cancel. */
function FolderPathInput({ path, scope, onNavigate, onFile, onDone }: {
  path: string; scope: SessionScope; onNavigate(path: string): void; onFile(path: string): void; onDone(): void
}): ReactNode {
  const [value, setValue] = useState(path)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const generation = useRef(0)
  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select() }, [])
  useEffect(() => () => { generation.current += 1 }, [])

  const commit = (): void => {
    const input = value.trim()
    if (input === '' || input === path) { onDone(); return }
    const seq = ++generation.current
    setBusy(true)
    void api.fsInspect(scope, resolveSidebarPath(path, input)).then(target => {
      if (seq !== generation.current) return
      onDone()
      if (target.isDir) onNavigate(target.path)
      else onFile(target.path)
    }).catch((failure: unknown) => {
      if (seq !== generation.current) return
      setBusy(false)
      setError(pathErrorMessage(failure))
    })
  }

  return <div className={css.folderPathEditor}>
    <input ref={inputRef} className={clsx(css.folderPathInput, error !== '' && css.folderPathInputError)} value={value}
      aria-label={t('folderBreadcrumbs')} placeholder={t('folderPathPlaceholder')} aria-invalid={error !== ''} aria-busy={busy}
      spellCheck={false} autoComplete="off"
      onChange={event => { setValue(event.target.value); setError('') }}
      onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); commit() }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); generation.current += 1; onDone() }
      }}
      onBlur={() => { generation.current += 1; onDone() }} />
    {error !== '' && <div role="alert" className={css.folderPathError}>{error}</div>}
  </div>
}

export function FolderView({ path, scope, exclude, service, visible = true, onDirectory, onFile, onReveal }: {
  path: string; scope: SessionScope; exclude: string[]; service?: BetterSidebarService; visible?: boolean
  onDirectory(path: string): void; onFile(path: string): void; onReveal(): void
}) {
  const git = useGitStatus(scope, { visible, poll: false })
  const [refresh, setRefresh] = useState(0)
  const [editing, setEditing] = useState(false)
  const reload = (): void => { setRefresh(value => value + 1); git.refresh() }
  const navigate = (target: string): void => { if (target === path) reload(); else onDirectory(target) }
  const [state, setState] = useState<{ path: string; entries?: FsEntry[]; error?: string; truncated?: boolean }>({ path })
  // Loading copy appears only for slow listings, so fast hops do not flash.
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setState({ path })
    setSlow(false)
    const timer = setTimeout(() => setSlow(true), 250)
    void api.fsTree(scope, path, exclude, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setState({ path, entries: result.entries, truncated: result.truncated })
      markDirectories(result.entries.filter(entry => entry.isDir).slice(0, 64).map(entry => entry.path))
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({ path, error: pathErrorMessage(error) })
    })
    return () => { controller.abort(); clearTimeout(timer) }
  }, [scope.sessionId, scope.cwd, path, JSON.stringify(exclude), refresh])
  useEffect(() => { setEditing(false) }, [path])
  const ready = state.path === path
  const parent = parentDirectory(path)
  const entries = ready ? state.entries?.slice().sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true })) : undefined
  const folders = entries?.filter(entry => entry.isDir).length ?? 0
  const listRef = useRef<HTMLDivElement>(null)

  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l') { event.preventDefault(); setEditing(true); return }
    if (event.altKey && event.key === 'ArrowUp' && parent !== path) { event.preventDefault(); onDirectory(parent); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])
    if (rows.length === 0 || event.altKey) return
    const at = rows.indexOf(document.activeElement as HTMLButtonElement)
    if (at === -1 && !listRef.current?.contains(document.activeElement)) return
    event.preventDefault()
    rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus()
  }

  return <section className={css.folderView} aria-label={t('folderView')} onKeyDown={onKeyDown}>
    <div className={css.folderBar}>
      <ToolButton label={t('folderUp')} shortcut={['Alt', '↑']} disabled={parent === path} onClick={() => onDirectory(parent)}><VscArrowUp size={14} /></ToolButton>
      <FolderPathBar path={path} workspaceRoot={scope.cwd} scope={scope} onNavigate={navigate} onFile={onFile} editing={editing} setEditing={setEditing} />
      <ToolButton label={t('refresh')} onClick={reload}><IconRefreshOutlineRegular size={14} /></ToolButton>
      <ToolButton label={t('folderRevealInTree')} onClick={onReveal}><VscTarget size={14} /></ToolButton>
    </div>
    <div ref={listRef} className={css.folderList}>
      {!ready || (!state.entries && !state.error)
        ? slow && <div className={css.folderState}>{t('loading')}</div>
        : state.error !== undefined
          ? <div role="alert" className={clsx(css.folderState, css.folderStateError)}>
            <span>{state.error}</span>
            <button type="button" className={css.folderStateAction} onClick={reload}>{t('retry')}</button>
          </div>
          : entries?.length === 0
            ? <div className={css.folderState}>
              <IconFolderOpenOutlineRegular size={28} className={css.folderStateIcon} />
              <span>{t('folderEmpty')}</span>
            </div>
            : entries?.map(entry => <button
              type="button" key={entry.path} className={clsx(css.explorerRow, css.folderRow, entry.hidden && css.explorerHidden, entry.broken && css.explorerBroken, entry.isDir && git.dirHasChanges(entry.path) && css.explorerDirChanged)}
              title={entry.broken ? `${entry.path} — ${t('brokenSymlink')}` : entry.path}
              onClick={() => entry.isDir ? onDirectory(entry.path) : onFile(entry.path)}
            ><ExplorerEntryLabel entry={entry} service={service} gitTone={entry.isDir ? undefined : git.statusOf(entry.path)?.tone} gitLetter={entry.isDir ? undefined : git.statusOf(entry.path)?.letter} />
              {entry.isDir && <IconChevronRightOutlineRegular size={12} className={css.folderRowChevron} />}
            </button>)}
      {ready && state.truncated && <div className={css.folderNote}>{t('folderTruncated')}</div>}
    </div>
    {entries !== undefined && entries.length > 0 && <div className={css.folderStatus}>{t('folderCount', { folders, files: entries.length - folders })}</div>}
  </section>
}
