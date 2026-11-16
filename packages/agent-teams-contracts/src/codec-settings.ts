/** Strict decoder for settings ownership inputs (contract section 5). */
import { type SettingsOwner } from './settings.ts';
import { recordOf, requireKeys, textOf, tokenOf } from './codec-helpers.ts';

/** Browser/Host boundary input. The capability never crosses this boundary. */
export function decodeSettingsOwner(value: unknown, path = 'owner'): SettingsOwner {
  const record = recordOf(value, path);
  requireKeys(record, path, ['id', 'namespace', 'label', 'settingsPageId']);
  return {
    id: tokenOf(record.id, `${path}.id`),
    namespace: tokenOf(record.namespace, `${path}.namespace`),
    label: textOf(record.label, `${path}.label`),
    settingsPageId: tokenOf(record.settingsPageId, `${path}.settingsPageId`),
  };
}
