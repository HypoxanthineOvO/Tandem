/**
 * Notice and formatting helpers shared by the Settings › Models surfaces of
 * this plugin: the provider-card extension, the footer, and Subagents.
 */
import { createReadbackWrite, ErrorState, type WriteOutcome } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ConsoleV3Patch, ConsoleV3View } from '../../console-v3-contract.js';
import type { ModelsKey } from './locales.js';
import { ModelsError, patchModels, readModels, type ModelsRpc } from './rpc.js';

/** Translator of the `vsp.settings-models` namespace. */
export type ModelsTranslate = (key: ModelsKey) => string;

/**
 * Replace `{name}` placeholders.
 * @param text - localized template.
 * @param values - placeholder values.
 * @returns the filled text; unknown placeholders stay verbatim.
 */
export function fmt(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/gu, (match, key: string) => (Object.hasOwn(values, key) ? String(values[key]) : match));
}

const INVALID_CODES = new Set(['consoleInvalidInput', 'consoleInconsistent', 'consoleApplyFailed', 'consoleModelMissing', 'consoleRoleAccess', 'consoleEffortUnsupported', 'consolePoolMissing']);

/** One inline write or read outcome. */
export type Notice = { tone: 'error' | 'warn'; text: string; detail?: string | undefined; unconfirmed?: boolean };

/** Map a routing write outcome to its notice; applied writes have none. */
export function routingNotice(outcome: WriteOutcome<ConsoleV3View, ConsoleV3View>, t: ModelsTranslate): Notice | undefined {
  if (outcome.kind === 'applied') return undefined;
  if (outcome.kind === 'conflict') return { tone: 'warn', text: t('error.conflict') };
  const error = outcome.error;
  const code = error instanceof ModelsError ? error.code : '';
  const detail = error instanceof ModelsError ? error.detail : String(error);
  if (outcome.kind === 'unknown') return { tone: 'error', text: t('error.unconfirmed'), detail, unconfirmed: true };
  if (INVALID_CODES.has(code)) return { tone: 'error', text: t('error.invalid'), detail };
  return { tone: 'error', text: t('error.notApplied'), detail };
}

/** Map a network write failure to its notice. */
export function networkNotice(error: unknown, t: ModelsTranslate): Notice {
  const code = error instanceof ModelsError ? error.code : '';
  const detail = error instanceof ModelsError ? error.detail : String(error);
  if (code === 'NETWORK_CONFIG_INVALID') return { tone: 'error', text: t('error.networkInvalid'), detail };
  if (code === 'NETWORK_LEGACY_UNVERIFIED') return { tone: 'error', text: t('error.networkLegacy'), detail };
  if (code === 'NETWORK_AUTH_UNSUPPORTED' || code === 'NETWORK_TRANSPORT_UNSUPPORTED') return { tone: 'error', text: t('error.networkUnsupported'), detail };
  if (code === 'NETWORK_GROUP_COOLDOWN') return { tone: 'error', text: t('error.networkCooldown'), detail };
  if (code === 'SETTINGS_CONFLICT' || code === 'NETWORK_REVISION_RETIRED') return { tone: 'warn', text: t('error.conflict') };
  if (code.startsWith('NETWORK_')) return { tone: 'error', text: t('error.networkMismatch'), detail };
  return { tone: 'error', text: t('error.generic'), detail };
}

/** Render one notice inline; an unconfirmed write offers a read-only recheck. */
export function NoticeLine({ notice, t, recheck }: { notice: Notice | undefined; t: ModelsTranslate; recheck?: (() => void) | undefined }) {
  if (notice === undefined) return null;
  if (notice.tone === 'warn') return <p className="vspm-notice-warn" role="status">{notice.text}</p>;
  // "Check again" reads the state once; it never resends the write.
  const actions = notice.unconfirmed && recheck ? [{ label: t('error.recheck'), onClick: recheck }] : undefined;
  return <ErrorState layout="inline" message={notice.text} details={notice.detail} actions={actions} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />;
}


/**
 * Write whole routing sections once through the single VSP writer and read back (H-9).
 * A lost reply or timeout is only read back, never resent.
 * @param rpc - connection RPC face.
 * @param base - the view the edit was based on.
 * @param patch - replacement sections.
 * @param applied - whether a read view shows the edit.
 * @returns the outcome and the latest known view, when one was read.
 */
export async function writeSectionsOnce(
  rpc: ModelsRpc, base: ConsoleV3View, patch: Omit<ConsoleV3Patch, 'revision'>, applied: (view: ConsoleV3View) => boolean,
): Promise<{ outcome: WriteOutcome<ConsoleV3View, ConsoleV3View>; view: ConsoleV3View | undefined }> {
  const write = createReadbackWrite<ConsoleV3View, ConsoleV3View>({
    expectedRevision: base.revision,
    write: ({ expectedRevision }) => patchModels(rpc, String(expectedRevision), patch),
    readback: () => readModels(rpc),
    applied,
    classify: error => (error instanceof ModelsError && error.code === 'consoleConflict' ? 'conflict' : 'failed'),
    maxUncertainResends: 0,
  });
  const outcome = await write.run();
  const view = outcome.kind === 'unknown' ? undefined : outcome.kind === 'applied' ? (outcome.result ?? outcome.state) : outcome.state;
  return { outcome, view };
}
