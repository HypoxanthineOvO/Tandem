/** Branded identities from contract section 2. Values are minted only by decoders. */
export type Id<K extends string> = string & { readonly __id: K };
export type SessionId = Id<'session'>;
export type OperationId = Id<'operation'>;
export type AccountId = Id<'public-account'>;
export type DecisionId = Id<'account-decision'>;
