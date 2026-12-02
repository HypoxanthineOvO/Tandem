import * as llm from '@deepseek-ai/dsh-llm';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';

type SystemAttribution = {
  senderKind: 'system'; displayName: string; relation: 'system'; category: 'notice'; recipientSessionId: SessionId;
};
const host = llm as typeof llm & {
  systemInput?(session: SessionId, displayName: string): SystemAttribution;
  attributedInput?(content: readonly ContentBlock[], origin: SystemAttribution): { content: readonly ContentBlock[]; attributionV1: SystemAttribution };
};

/** Keep native attribution when available and preserve the notice body on older hosts. */
export function systemNotice(text: string, session: SessionId, displayName: string) {
  const content: ContentBlock[] = [{ type: 'text', text }];
  if (host.attributedInput && host.systemInput) return host.attributedInput(content, host.systemInput(session, displayName));
  return { content };
}
