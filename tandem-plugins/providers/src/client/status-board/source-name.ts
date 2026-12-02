/** Provider (source) display labels for the status board. */
import { providerDisplayName } from '../../model-display-name.js';

/** A source identity as the console projection and quota cards report it. */
export interface SourceNameInput {
  id: string;
  /** Host-resolved label (configured routing name, else the configured LLM provider name). */
  displayName?: string | undefined;
  /** Configured routing name. */
  name?: string | undefined;
  /** Quota cards attached to the source; one shared card source name is a label too. */
  cards?: readonly { sourceName?: string | undefined }[] | undefined;
}

/**
 * Resolve one source's display label with its configured capitalization. Candidates that repeat
 * the id or are themselves lowercase identifiers are skipped; in order: Host display name, routing name, the single source name of
 * the attached quota cards, then the built-in brand label (`providerDisplayName`).
 * @param source - console source or quota card identity.
 * @returns the label to show; never an empty string.
 */
export function sourceLabel(source: SourceNameInput): string {
  const cardNames = new Set((source.cards ?? []).map(card => card.sourceName?.trim()).filter((name): name is string => !!name));
  const candidates = [source.displayName, source.name, cardNames.size === 1 ? [...cardNames][0] : undefined];
  // A lowercase slug ("deepseek", "minimax-cn") is an identifier carried in a name field, not a label.
  const label = candidates.find((name): name is string => !!name?.trim() && name.trim() !== source.id.trim() && !/^[a-z0-9._/-]+$/.test(name.trim()));
  return label?.trim() ?? providerDisplayName(source.id);
}
