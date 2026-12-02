/** Assemble current Host rules without editing historical request prefixes. */
import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { createDeveloperMessage, createSystemMessage, createUserMessage, type Message, type ToolSchema } from '@deepseek-ai/dsh-llm';
import { pluginRecordOf, type Session, type SessionLogOffset, type SessionSeq } from '@deepseek-ai/dsh-session';
import { stripManagedExpertGuide } from './delegation.js';
import { workRulesNotice } from './work-rules-notice.js';

/** Legacy snapshot key; retained for audit and released-session reads. */
export const EXPERT_GUIDE_EVENT = 'plugin:vsp/expert-guide' as const;
interface ExpertGuideSnapshot { version: 1; sessionId: string; text: string }
/** One synchronous sample of the effective Host and session capability projections. */
export interface WorkRuleRevision {
  settingsRevision: string;
  directoryRevision: string;
  roleManualRevision: string;
  capabilityRevision: string;
}
/** Model-facing rules compiled from the same sample as their revision. */
export interface WorkRulesSample { revision: WorkRuleRevision; text: string }

declare module '@deepseek-ai/dsh-session' { interface PluginRecordMap { 'plugin:vsp/expert-guide': ExpertGuideSnapshot } }
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'vsp-expert-guide': { kind: 'vsp-expert-guide'; sessionId: string; text: string };
    'vsp-work-rules': { kind: 'vsp-work-rules'; sessionId: string; revision: WorkRuleRevision; form: 'instructions' };
    'vsp-work-rules-notice': { kind: 'vsp-work-rules-notice'; sessionId: string; revision: WorkRuleRevision; form: 'notice'; summary: string };
    'vsp-guide-retired': { kind: 'vsp-guide-retired' };
  }
}

/** Stable revision across restarts; object order is not a configuration change. */
export function workingRevision(value: unknown): string {
  const json = JSON.stringify(value, (_key, entry: unknown) => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : entry);
  return createHash('sha256').update(json ?? '').digest('hex');
}
const revisionKey = (value: WorkRuleRevision) => workingRevision(value);
const replacement = (seq: SessionSeq) => ({ surfaceOp: { op: 'replace' as const, startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
interface RequestPosition { turn: number; step: number }
function retireMessage(session: Session, seq: SessionSeq, position: RequestPosition): void {
  session.append('developer/message', {
    ...position,
    message: createDeveloperMessage({ source: { kind: 'vsp-guide-retired' }, content: [] }),
  }, replacement(seq));
}

/** Apply the same filtering to manually and automatically compacted conversation ranges. */
export function workingRulesSummaryMessage(message: Message): Message | null {
  if (message.role === 'user' && ['vsp-expert-guide', 'vsp-work-rules', 'vsp-work-rules-notice'].includes(message.source.kind)) return null;
  if (message.role !== 'system') return message;
  const [block] = message.content;
  if (message.content.length !== 1 || block?.type !== 'text') return message;
  const clean = stripManagedExpertGuide(block.text);
  return clean === block.text ? message : clean ? { ...message, content: [{ ...block, text: clean }] } : null;
}

/** Hide only source-tagged old notices and whole managed system ranges in new request prefixes. */
export function retireLegacyGuides(session: Session, position: RequestPosition): boolean {
  const nodes = [...session.surface.nodes];
  let changed = false;
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (event?.type === 'user/message' && event.data.source.kind === 'vsp-expert-guide') {
      retireMessage(session, seq, position);
      changed = true;
    } else if (event?.type === 'system/message') {
      const [block] = event.data.message.content;
      if (event.data.message.content.length !== 1 || block?.type !== 'text') continue;
      const clean = stripManagedExpertGuide(block.text);
      if (clean === block.text) continue;
      session.append('system/message', { ...position, message: createSystemMessage(clean) }, replacement(seq));
      changed = true;
    }
  }
  return changed;
}

interface RuleHistory { cursor: SessionLogOffset; seen: Set<string>; hasOwnGuide: boolean }

/** Track the retained rules separately from ordinary runtime context; notices are deduplicated by durable message history. */
export function createSessionWorkRules() {
  const histories = new WeakMap<Session, RuleHistory>();
  return (session: Session, sample: WorkRulesSample | undefined, position: RequestPosition) => {
    if (!sample) return [];
    const current = revisionKey(sample.revision);
    const history = histories.get(session) ?? { cursor: session.inheritedEventCount, seen: new Set<string>(), hasOwnGuide: false };
    for (const event of session.snapshotEvents(history.cursor)) {
      if (event.type === 'user/message') {
        const source = event.data.source;
        if ((source.kind === 'vsp-work-rules' || source.kind === 'vsp-work-rules-notice') && source.sessionId === session.id) {
          history.hasOwnGuide = true;
          history.seen.add(revisionKey(source.revision));
        }
      } else if (pluginRecordOf(event)?.type === EXPERT_GUIDE_EVENT) history.hasOwnGuide = true;
    }
    history.cursor = session.seq;
    histories.set(session, history);
    let retained = false;
    for (const seq of [...session.surface.nodes]) {
      const event = session.eventAt(seq);
      if (event?.type !== 'user/message' || event.data.source.kind !== 'vsp-work-rules') continue;
      if (event.data.source.sessionId === session.id && revisionKey(event.data.source.revision) === current) {
        retained = true;
      } else {
        retireMessage(session, seq, position);
      }
    }
    if (retained) return [];
    const { revision } = sample;
    const rules = createUserMessage({
      source: { kind: 'vsp-work-rules', sessionId: session.id, revision, form: 'instructions' },
      content: [{ type: 'text', text: `当前工作规则（${current.slice(0, 16)}）\n${sample.text}` }],
    });
    return history.hasOwnGuide && !history.seen.has(current) ? [workRulesNotice(session.id, revision), rules] : [rules];
  };
}

/** Admit current rules after the route is prepared; diagnostics and rejected steps do not announce revisions. */
export function registerSessionExpertGuide(ctx: Context, sample: (agent: Agent, tools: readonly ToolSchema[]) => WorkRulesSample | undefined): void {
  const rules = createSessionWorkRules();
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next();
    return { ...result, sections: result.sections.flatMap(section => section.name === 'vsp:expert-routing'
      ? [] : [{ ...section, text: stripManagedExpertGuide(section.text) }]) };
  });
  // The optional compaction provider owns this runtime event and is not a VSP peer dependency.
  const onSummaryInput = ctx.on as (name: 'compaction/summary-input', listener: (input: { session: Session; messages: readonly Message[] }, next: () => readonly Message[]) => readonly Message[]) => void;
  onSummaryInput('compaction/summary-input', (_input, next) => next().flatMap(message => {
    const projected = workingRulesSummaryMessage(message);
    return projected === null ? [] : [projected];
  }));
  ctx.on('agent/request-context', ({ agent, tools, turn, step }, next) => {
    const earlier = next();
    const sampled = sample(agent, tools);
    retireLegacyGuides(agent.session, { turn, step });
    return [...earlier, ...rules(agent.session, sampled, { turn, step })];
  });
}
