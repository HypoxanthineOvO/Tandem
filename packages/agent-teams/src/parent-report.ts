/** The core owns one-shot authorization, idempotence and persistence for this reminder. */
import { SubagentHumanTurnObserver, type SubagentDirectHumanTurn } from '@deepseek-ai/dsh-subagent'
export const HUMAN_SUMMARY_REMINDER = '用两三句话向直接上级说明：用户确认了什么、方向有什么变化、上级下一步需要做什么。只整理本回合已有结论，不继续调查。这是回合简报，不是 continuity 决议，也不代替用户确认。用 send_message(to:"parent", kind:"report", report_kind:"human-summary", reply_to:本提醒的消息ID) 发送；本提醒的消息ID由当前消息的标识给出。'
export class CollaborationHumanObserver extends SubagentHumanTurnObserver {
  onTurnEnded(turn: SubagentDirectHumanTurn): void {
    turn.queueReminder([{ type: 'text', text: HUMAN_SUMMARY_REMINDER }])
  }
}
