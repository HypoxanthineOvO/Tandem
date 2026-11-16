/** Native settings ownership extension, contract section 5. */
export interface SettingsOwner {
  id: string;
  /** Exact Settings entry id; AgentTeams claims `subagent-model-selection-settings`. */
  namespace: string;
  label: string;
  /** Registered internal destination, not an arbitrary URL. */
  settingsPageId: string;
}
declare const settingsOwnerCapability: unique symbol;
export interface SettingsOwnerCapability {
  readonly [settingsOwnerCapability]: true;
}
export interface SettingsOwnershipState {
  revision: number;
  owner?: SettingsOwner;
}
export interface SettingsOwnershipLease {
  /** Host object identity; never serialized. */
  capability: SettingsOwnerCapability;
  /** Wait for admitted writes/rollback, then revoke. */
  release(): Promise<void>;
}
export interface ConfigWriteOwnership {
  claim(owner: SettingsOwner, signal: AbortSignal): Promise<SettingsOwnershipLease>;
  getSnapshot(namespace: string): SettingsOwnershipState;
  subscribe(listener: () => void): () => void;
}
export interface SettingsWriteAccess {
  owner?: SettingsOwnerCapability;
}
export interface OwnedSettingsWriter {
  mutate(
    ns: string,
    ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[],
    expectedRevision?: number,
    access?: SettingsWriteAccess,
  ): Promise<void>;
  update(ns: string, patch: object, expectedRevision?: number, access?: SettingsWriteAccess): Promise<void>;
  replace(ns: string, section: object, expectedRevision?: number, access?: SettingsWriteAccess): Promise<void>;
}
