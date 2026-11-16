/**
 * AgentTeams routing logic for step 1 of the contract implementation order:
 * migration, request authorization, save-time pool checks and the degraded
 * runtime display projection. Runtime- and Core-dependent scenarios stay as
 * todo contract tests until their lifecycle questions are answered.
 */
export * from './migration.ts';
export * from './authorization.ts';
export * from './runtime-display.ts';
