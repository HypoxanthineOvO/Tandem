import type { VaultStatusCode, Revision, VaultRef } from './common.ts'
import type { TargetSummary } from './targets.ts'

/** Program identity is issued by composition; never deserialized from programId JSON.
 * unique symbol is only a TypeScript constraint. The issuer MUST validate runtime object
 * identity in its private registry (e.g. WeakMap), not accept a cast, copied object or programId. */
declare const programCapabilityBrand: unique symbol
export interface ProgramCapability { readonly [programCapabilityBrand]: true }
export interface ProgramDescription { configured: boolean; available: boolean; revision: Revision; status: VaultStatusCode }
export interface ProgramReadRequest { entryId: string; fieldIds: string[]; expectedRevision?: string; target?: TargetSummary }
export interface CredentialUseRequest { binding: string | { ref: VaultRef }; target: TargetSummary }
export interface ProgramRegistration { programId: string; kind: 'in-process' | 'unix-socket' }
/** Non-secret frame fields; transport authenticates before dispatch and does not trust input programId. */
export interface ProgramFrame<T> { protocolVersion: 1; requestId: string; method: 'describe' | 'readFields' | 'writeFields' | 'updateLoginState'; input: T }
export interface ProgramPeer { uid: number; capability: Uint8Array }
export interface ProgramReady { ready: boolean; status: VaultStatusCode }
