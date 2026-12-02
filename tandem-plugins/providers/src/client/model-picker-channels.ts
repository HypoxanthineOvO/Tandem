import { modelDisplayName, providerDisplayName } from '../model-display-name.js';
import { type CanonicalModelGroup, type ModelPreferences, type ModelSelection, type ModelSource } from './model-catalog.js';

/** Keep different wire IDs addressable unless the model directory explicitly aliases them. */
export function pickerChannels(group: CanonicalModelGroup, _preferences: ModelPreferences, _current: ModelSelection | null): ModelSource[] {
  return group.sources;
}

export function pickerChannelLabel(source: ModelSource, channels: readonly ModelSource[]): string {
  const label = providerDisplayName(source.provider, source.providerName);
  const sameName = channels.filter(other => providerDisplayName(other.provider, other.providerName) === label);
  if (sameName.length <= 1) return label;
  if (!sameName.some(other => other.provider === source.provider && other.key !== source.key)) return `${label} · ${source.provider}`;
  const name = modelDisplayName(source.model.id, source.model);
  const duplicate = sameName.some(other => other.key !== source.key && modelDisplayName(other.model.id, other.model) === name);
  const detail = duplicate ? `${name} (${modelDisplayName(source.model.id)})` : name;
  const ambiguous = sameName.filter(other => modelDisplayName(other.model.id, other.model) === name && modelDisplayName(other.model.id) === modelDisplayName(source.model.id));
  return `${label} · ${detail}${ambiguous.length > 1 ? ` · ${source.provider}/${source.model.id}` : ''}`;
}
