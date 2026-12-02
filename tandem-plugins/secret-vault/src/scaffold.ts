import { VaultError, type VaultStatus } from './contract/common.ts'
import type { AiApi, UserApi } from './contract/modules.ts'
/** Placeholder operations fail closed; no fake success, external I/O or background work. */
export function unavailable(): never { throw new VaultError('NOT_IMPLEMENTED') }
export function notReadyStatus(): VaultStatus {
  return { configured: false, available: false, ready: false, status: 'NOT_READY', revision: 'skeleton-0', externalEdit: false, writingPaused: true }
}
/** AI API whose every operation fails with `NOT_IMPLEMENTED`. */
export function createUnavailableAiApi(): AiApi { return { list: unavailable, resolve: unavailable, use: unavailable, request: unavailable } }
/** User API whose every call fails with `NOT_IMPLEMENTED`. */
export function createUnavailableUserApi(): UserApi { return { call: unavailable } }
