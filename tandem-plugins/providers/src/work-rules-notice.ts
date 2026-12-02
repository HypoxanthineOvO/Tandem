/** System notice producer for current work rules. */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { systemNotice } from './system-notice.js';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { WorkRuleRevision } from './session-expert-guide.js';

/** Attribute an admitted revision notice to the Host working-rules producer. */
export function workRulesNotice(sessionId: SessionId, revision: WorkRuleRevision) {
  const summary = '工作规则已更新。请按当前规则和本会话提供的工具行事。';
  return createUserMessage({
    source: { kind: 'vsp-work-rules-notice', sessionId, revision, form: 'notice', summary },
    ...systemNotice(summary, sessionId, '工作规则'),
  });
}
