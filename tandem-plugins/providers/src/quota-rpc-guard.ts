import { QuotaCardsError } from './quota-cards.js';
interface TypedQuotaWriter {
  savePreferences(value: unknown): Promise<unknown>;
  saveBinding(value: unknown): Promise<unknown>;
}
/** Legacy reader never acquires a second v1 writer through the newer editing RPCs. */
export async function saveTypedQuota(writer: TypedQuotaWriter | undefined, reader: 'v1' | 'legacy' | undefined,
  endpoint: 'saveQuotaPreferences' | 'saveQuotaBinding', value: unknown): Promise<unknown> {
  if (!writer || reader === 'legacy') throw new QuotaCardsError('quotaCardsUnavailable');
  return endpoint === 'saveQuotaPreferences' ? writer.savePreferences(value) : writer.saveBinding(value);
}
