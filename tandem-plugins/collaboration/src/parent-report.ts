/** Child-only task guidance for a trusted direct input. */
import { createUserMessage, userInputBody, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { TaskCoordinate } from './task-cas.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'collab-task-review': { kind: 'collab-task-review' } }
}

/** Tell the child which task version and input to cover without changing the human's input. */
export function taskReviewNotice(human: UserMessage, card?: TaskCoordinate): UserMessage {
  const coordinates = card ? `revision=${card.revision}, digest=${card.digest}。` : '用 collab_status 读取当前卡。'
  const body = userInputBody(human)
  const decisionRequest = body.length === 1 && body[0].type === 'text' && /^(提交连续性决议|把这个记下来)$/.test(body[0].text)
  const preview = decisionRequest ? ' 本条只请求预览：调用 continuity_prepare，原样显示 displayText；等真人下一条精确确认再提交。' : ''
  return createUserMessage({ source: { kind: 'collab-task-review' }, content: [{ type: 'text',
    text: `回答真人前更新本人任务卡。输入 ID：${human.id}。${coordinates} 用 collab_update_task；无变化用空 patch、reviewedThrough=true。不发回合简报。${preview}` }] })
}
