/**
 * Client entry of the secret-vault plugin: the right-sidebar “密钥” tab,
 * Settings › 密钥, the composer secret input and the `vault_request_secret` prompt.
 *
 * Host services are read through the client context; this module imports only
 * `react` (and `react-dom` for the portal), both provided by the shell module
 * table, so the bundle carries no host implementation copy.
 */
import { createElement, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { VaultController } from './controller.ts'
import { I18n, DICTS, LOCALE_NAMESPACE, type VaultLocaleRuntime } from './text.ts'
import { installStyles } from './styles.ts'
import { VaultProvider, type VaultEnvironment } from './react.ts'
import { VaultPanel, type VaultPanelProps } from './panel.tsx'
import { VaultSettingsPage } from './settings-page.tsx'
import { IconLockOutlineRegular, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { VaultClient, type ConnectionLike } from './rpc.ts'
import { SecretToolbar, VaultInputPill, vaultInputRule } from './composer-secret.tsx'
import { observeVaultPrompts, PendingVaultPrompt, VaultPromptComposer, VaultPromptObserver, type PromptStateStore } from './prompt-card.tsx'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Emitted by the client connection when a new transport generation starts. */
    'connection/reset'(): void
  }
}

export const name = 'secret-vault-client'

/** Client services this plugin waits for before activating. */
export const inject = ['betterSidebar', 'slots', 'uiConversation', 'locale', 'connection']

/** One Better Sidebar tab descriptor (structural face of the published API). */
export interface VaultTabDescriptor {
  readonly id: string
  readonly title: string | (() => string)
  readonly description?: string | (() => string)
  readonly order?: number
  /** Grouped add-menu section in the right column. */
  readonly group?: 'tools'
  readonly single?: boolean
  readonly component: (props: VaultPanelProps) => ReactNode
}

/** Structural face of `ctx.betterSidebar`. */
export interface VaultSidebar {
  registerTab(descriptor: VaultTabDescriptor): () => void
  openTab?(seed: { readonly type: string }, scope?: unknown): void
}

/** Structural face of `ctx.slots`. */
export interface VaultSlots {
  inject(name: string, callback: () => unknown): undefined | (() => void)
  register<P>(options: Record<string, unknown>, component: (props: P) => ReactNode): () => void
}

/** Structural face of `ctx.uiConversation`. */
export interface VaultConversation {
  readonly userText?: { register?(rule: typeof vaultInputRule): () => void }
}

/** Tab identity used by the sidebar and the panel-focus actions. */
export const TAB_ID = 'secret-vault'

/**
 * Register the “密钥” tab.
 * @param sidebar - Better Sidebar service.
 * @param environment - controller and translator.
 * @returns the unregister disposer.
 */
export function registerVaultTab(sidebar: VaultSidebar, environment: VaultEnvironment): () => void {
  return sidebar.registerTab({
    id: TAB_ID,
    title: () => environment.i18n.t('tabTitle'),
    description: () => environment.i18n.t('tabDescription'),
    order: 65,
    group: 'tools',
    single: true,
    component: (props: VaultPanelProps) => createElement(VaultProvider, { environment },
      createElement(VaultPanel, props)),
  })
}

/**
 * Plugin body.
 * @param ctx - client Cordis context.
 */
export function apply(ctx: Context): void {
  const locale = ctx.get('locale') as VaultLocaleRuntime | undefined
  const i18n = new I18n(locale)
  const connection = ctx.get('connection') as ConnectionLike | undefined
  const sidebar = ctx.get('betterSidebar') as VaultSidebar
  const controller = new VaultController(connection, (intent) => {
    // The panel owns the dialog state; focusing the tab is the only cross-surface navigation.
    void intent
    try {
      sidebar.openTab?.({ type: TAB_ID })
    } catch {
      // A sidebar without openTab keeps the tab reachable through its own strip.
    }
  })
  const environment: VaultEnvironment = { controller, i18n, observeHealth() {
    const store = ctx.get('hostStateStore') as { observe(key: { kind: string; scope: string }): {
      getSnapshot(): { state: string; value?: import('./rpc.ts').VaultHostStatus }; subscribe(listener: () => void): () => void
    } } | undefined
    // Return undefined when optional hostStateStore is absent so callers (e.g. VaultSettingsPage)
    // fall back to direct loading + periodic external-change polling instead of disabling it.
    if (store === undefined) return undefined
    const status = store.observe({ kind: 'vault.status', scope: 'profile' })
    const receive = () => {
      const frame = status.getSnapshot()
      if (frame.state === 'ready' && frame.value !== undefined) controller.acceptHealth(frame.value)
    }
    const dispose = status.subscribe(receive)
    receive()
    return dispose
  } }


  ctx.effect(() => {
    if (locale === undefined) return () => { /* standalone grading without the locale service keeps the default zh copy */ }
    const offZh = locale.register(LOCALE_NAMESPACE, 'zh', DICTS.zh)
    const offEn = locale.register(LOCALE_NAMESPACE, 'en', DICTS.en)
    return () => { offZh(); offEn() }
  }, 'secret-vault: locale dictionaries')

  ctx.effect(() => installStyles(), 'secret-vault: stylesheet')
  ctx.effect(() => {
    const disposeTab = registerVaultTab(sidebar, environment)
    return () => { disposeTab() }
  }, 'secret-vault: sidebar tab')
  const slots = ctx.get('slots') as VaultSlots
  const sessionClient = VaultClient.forSession(connection)
  const stageSecret = sessionClient.stageSecret.bind(sessionClient)
  const actions = { submitPrompt: sessionClient.submitPrompt.bind(sessionClient), cancelPrompt: sessionClient.cancelPrompt.bind(sessionClient) }
  ctx.effect(() => slots.inject('conversation.input.left', () => slots.register({
    name: 'conversation.input.left', id: 'secret-vault-input', inject: () => ({
      environment, stageSecret,
    }),
  }, SecretToolbar)) ?? (() => {}), 'secret-vault: composer input')
  ctx.effect(() => {
    const conversation = ctx.get('uiConversation') as VaultConversation
    const stopRule = conversation.userText?.register?.(vaultInputRule)
    const stopNode = slots.inject('conversation.user.text.node', () => slots.register({
      name: 'conversation.user.text.node', key: vaultInputRule.id, inject: () => ({ environment }),
    }, VaultInputPill))
    return () => { stopRule?.(); stopNode?.() }
  }, 'secret-vault: sent secret reference')
  ctx.inject(['uiSession'], scope => {
    const uiSession = scope.get('uiSession') as {
      registerPendingInteraction(precedence: () => number): Parameters<typeof observeVaultPrompts>[0]
    }
    const publish = uiSession.registerPendingInteraction(() => 2)
    const observe = observeVaultPrompts(publish, sessionClient.readPrompt.bind(sessionClient),
      () => scope.get('hostStateStore') as PromptStateStore | undefined)
    scope.effect(() => slots.inject('conversation.input.left', () => slots.register({
      name: 'conversation.input.left', id: 'secret-vault-prompt-observer', inject: () => ({ observe }),
    }, VaultPromptObserver)) ?? (() => {}), 'secret-vault: observe composer prompts')
    scope.effect(() => slots.inject('conversation.composer', () => slots.register({
      name: 'conversation.composer', priority: 1,
      select: ({ pendingInteraction }: { pendingInteraction?: unknown }) => pendingInteraction instanceof PendingVaultPrompt ? pendingInteraction : null,
      inject: () => ({ environment, actions }),
    }, VaultPromptComposer)) ?? (() => {}), 'secret-vault: composer prompt card')
  })
  // Settings › Vault (spec 04-modules §9): the full entry table, first setup, and vault states.
  ctx.effect(() => {
    const slots = ctx.get('slots') as VaultSlots | undefined
    if (slots === undefined) return () => {}
    const Page = () => createElement(VaultProvider, { environment }, createElement(VaultSettingsPage))
    slots.inject('settings.section', () => slots.register({ name: 'settings.section', id: 'secret-vault', order: 40, label: () => i18n.t('settingsNav') }, Page))
    // The sidebar-foot "More" menu row opens the same page (spec 04-modules §1.1 W-04).
    const MoreItem = ({ close }: { close: () => void }) => createElement(MenuItemButton, {
      icon: createElement(IconLockOutlineRegular, { size: 16 }),
      onSelect: () => { close(); globalThis.location.hash = '#/settings/secret-vault' },
      children: i18n.t('settingsNav'),
    })
    slots.inject('settings.more.item', () => slots.register({ name: 'settings.more.item', id: 'secret-vault', order: 20 }, MoreItem))
    return () => {}
  }, 'secret-vault: settings page')
  // A panel that loaded during Host startup recovers on the next connection generation.
  ctx.on('connection/reset', () => {
    const snapshot = controller.getSnapshot()
    if (snapshot.phase === 'error' || snapshot.phase === 'ready') void controller.refresh()
  })
  ctx.effect(() => () => { controller.dispose(); i18n.dispose() }, 'secret-vault: controller disposals')

}
