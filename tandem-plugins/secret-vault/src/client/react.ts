/** React context and hooks shared by the panel, dialogs, cards and composer chip. */
import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from 'react'
import type { VaultController, VaultSnapshot } from './controller.ts'
import type { I18n, VaultTranslator } from './text.ts'

/** Values every vault component reads. */
export interface VaultEnvironment {
  readonly controller: VaultController
  readonly i18n: I18n
  readonly observeHealth?: () => (() => void) | undefined
}

const EnvironmentContext = createContext<VaultEnvironment | undefined>(undefined)

/**
 * Provide the vault environment to one render tree.
 * @param props - environment and children.
 * @returns the provider element.
 */
export function VaultProvider({ environment, children }: { readonly environment: VaultEnvironment; readonly children?: ReactNode }): ReactNode {
  return createElement(EnvironmentContext.Provider, { value: environment }, children)
}

/**
 * Access the vault environment.
 * @returns the current environment.
 * @throws when a component renders outside the provider.
 */
export function useVault(): VaultEnvironment {
  const value = useContext(EnvironmentContext)
  if (value === undefined) throw new Error('secret-vault component rendered outside its provider')
  return value
}

/** Subscribe to the non-secret snapshot. */
export function useSnapshot(): VaultSnapshot {
  const { controller } = useVault()
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
}

/** Translator bound to the live locale. */
export function useT(): VaultTranslator {
  const { i18n } = useVault()
  useSyncExternalStore(i18n.subscribe, i18n.getLocale, i18n.getLocale)
  return i18n
}
