import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { MaintenanceBanner, MaintenanceFlow, MaintenanceRunItem, type MaintenanceInjected } from './MaintenanceFlow.tsx'
import { createMaintenanceApi, parseMaintenanceStatus } from './maintenance-client.ts'
import { MaintenanceController } from './maintenance-controller.ts'

/**
 * Register the Web Host's maintenance status, controls, and progress feedback.
 * @param ctx - Client scope providing the authenticated Remote and Settings slots.
 */
export function registerMaintenance(ctx: Context): void {
  if (typeof window === 'undefined' || 'dshDesktop' in globalThis) return
  const reported = new Set<string>()
  const controller = new MaintenanceController(createMaintenanceApi((input, init) => fetch(input, init)), {
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: handle => window.clearTimeout(handle),
    visible: () => document.visibilityState !== 'hidden',
    reportedOperations: { has: id => reported.has(id), add: id => { reported.add(id) } },
  })
  ctx.effect(() => () => controller.dispose(), 'ui-settings-general: maintenance controller')
  ctx.remote.$on('lifecycle/status-changed', (value) => {
    const status = parseMaintenanceStatus(value)
    if (status !== undefined) controller.accept(status)
  })
  ctx.on('connection/reset', () => { void controller.refresh() })
  ctx.effect(() => {
    const onVisibility = () => controller.visibilityChanged()
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, 'ui-settings-general: maintenance visibility')
  void controller.refresh()
  const inject = (): MaintenanceInjected => ({
    hooks: { maintenance: controller.store },
    open: () => controller.open(),
    close: () => controller.close(),
    prepare: () => { void controller.prepare() },
    withdraw: () => { void controller.withdraw() },
    recheck: () => { void controller.recheck() },
    refresh: () => { void controller.refresh() },
    openSession: id => ctx.get('uiWorkspace')?.openSession(brandString<SessionId>(id)),
  })
  ctx.slots.inject('shell.overlay', function* () {
    yield ctx.slots.register({ name: 'shell.overlay', id: 'maintenance-flow', locale: 'settings', inject }, MaintenanceFlow)
    yield ctx.slots.register({ name: 'shell.overlay', id: 'maintenance-banner', locale: 'settings', inject }, MaintenanceBanner)
  })
  ctx.slots.inject('settings.general.group.data.item', () => ctx.slots.register({
    name: 'settings.general.group.data.item', id: 'maintenance', order: 1000, locale: 'settings', inject,
  }, MaintenanceRunItem))
}
