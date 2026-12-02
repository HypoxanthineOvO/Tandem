/** File actions shared by plugin editors and the host's document previews. */
import { IconDownloadOutlineRegular, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '../context-types.ts'
import { api, downloadUrl, type SessionScope } from './api.ts'
import { parseFileAddress } from './resource-address.ts'
import { splitTrailingLineSpec } from './path-line.ts'
import type { BetterSidebarService } from './service.ts'
import type { NativeTabRecords } from './native/tab-adapter.tsx'
import { t } from './locales.ts'
import css from './sidebar.module.css'

/** Download the saved bytes without changing the active document. */
export function downloadFile(scope: SessionScope, path: string): void {
  const anchor = document.createElement('a')
  anchor.href = downloadUrl(scope, path)
  anchor.download = ''
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

/** Always-visible download action for any file viewer. */
export function FileDownloadButton({ scope, path }: { scope: SessionScope; path: string }) {
  return <button type="button" className={css.iconButton} aria-label={t('download')} title={t('download')} onClick={() => { downloadFile(scope, path) }}><IconDownloadOutlineRegular size={14} /></button>
}

/** Contribute to existing host slots without replacing host document renderers. */
export function registerFileActions(ctx: Context, service: BetterSidebarService, records: NativeTabRecords): void {
  ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register({
    name: 'sidebar.right.tab.document.actions', id: 'better-sidebar-download',
    inject: (sessionId: string) => ({ sessionId }),
  }, ({ absolutePath, sessionId }: { absolutePath: string; sessionId: string }) => <FileDownloadButton scope={{ sessionId }} path={absolutePath} />))
  ctx.slots.inject('sidebar.right.tab.menu.item', () => ctx.slots.register({
    name: 'sidebar.right.tab.menu.item', id: 'better-sidebar-file-actions',
    inject: (sessionId: string) => ({ sessionId }),
  }, ({ tab, dismiss, sessionId }: { tab: { id: string; contentId: string }; dismiss: () => void; sessionId: string }) => {
    const file = parseFileAddress(tab.contentId)
    const record = records.get(sessionId, tab.id)?.tab
    const path = record?.path ?? (file === undefined ? undefined : splitTrailingLineSpec(file.path)?.path ?? file.path)
    const meta = record?.meta as { dir?: boolean } | undefined
    if ((file === undefined && record?.type !== 'editor') || path === undefined || path === '' || meta?.dir === true) return null
    const scope = { sessionId: file?.scope === 'session' ? file.sessionId : sessionId }
    return <>
      <MenuItemButton icon={<IconDownloadOutlineRegular size={14} />} onSelect={() => { dismiss(); downloadFile(scope, path) }}>{t('download')}</MenuItemButton>
      <MenuItemButton onSelect={() => {
        dismiss()
        void api.fsInspect(scope, path).then(target => {
          service.openTab({ type: 'editor', meta: { treeRoot: target.parent } }, scope)
        }).catch((error: unknown) => { console.error('reveal file failed', error) })
      }}>{t('filesReveal')}</MenuItemButton>
    </>
  }))
}
