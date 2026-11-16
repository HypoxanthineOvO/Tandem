/**
 * Public contract package for the AgentTeams / Provider split.
 *
 * Types mirror contract sections 2-5 verbatim. Every value that crosses an
 * external boundary (Settings text, client RPC payloads, Provider requests,
 * runtime pages, journal entries) has a strict decoder in this package; callers
 * must decode before acting, and a decoder never coerces an invalid value.
 */
export { ContractDecodeError } from './errors.ts';
export type { Id, SessionId, OperationId, AccountId, DecisionId } from './ids.ts';
export * from './routing.ts';
export * from './provider.ts';
export * from './runtime.ts';
export * from './settings.ts';
export * from './codec-helpers.ts';
export * from './codec-routing.ts';
export * from './codec-provider.ts';
export * from './codec-runtime.ts';
export * from './codec-settings.ts';
