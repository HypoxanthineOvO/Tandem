import type { RecoveryFailure } from '../route-receipt.ts'
export type FailureInput = Partial<RecoveryFailure> & { message?: string }
export interface TerminalFailure { step: number; failure: FailureInput }
declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap { 'agent-teams-terminal-failure': TerminalFailure }
}
export const failureZh = { stopped: '本轮已停止', code: '错误码', category: '分类', interrupted: '运行已中断', signedOut: '账号已退出，请重新登录', tls: '服务商连接上游失败', connectTimeout: '建立连接超时', subscription: '订阅暂不可用', quota: '可用额度不足', limited: '服务商暂时限流', timeout: '等待模型内容超时', auth: '账号授权不可用', connection: '连接中断', empty: '未收到模型答案', invalid: '请求参数被拒绝', provider: '服务商请求失败' }
export type FailureKey = keyof typeof failureZh
export type FailureText = (key: FailureKey) => string
export const failureEn: Record<FailureKey, string> = { stopped: 'Turn stopped', code: 'Error code', category: 'Category', interrupted: 'Run interrupted', signedOut: 'Signed out; sign in again', tls: 'Provider upstream connection failed', connectTimeout: 'Connection timed out', subscription: 'Subscription unavailable', quota: 'Insufficient quota', limited: 'Provider rate limited', timeout: 'Timed out waiting for model content', auth: 'Authentication unavailable', connection: 'Connection interrupted', empty: 'No model answer received', invalid: 'Request parameters rejected', provider: 'Provider request failed' }
export const defaultFailureText: FailureText = key => failureZh[key]
export function redact(text: string): string {
  return text.replace(/((?:api[_-]?key|token|secret|authorization|password|credential)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[^\s]+/gi, '$1 [redacted]')
    .replace(/https?:\/\/[^\s]+/gi, url => url.replace(/([?&][^=]+)=([^&#]*)/g, '$1=[redacted]').replace(/\/\/[^/@]+@/, '//[redacted]@'))
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1600)
}
/** Classify Host summaries, with message support only for native/legacy errors. */
export function failureCardData(failure: FailureInput) {
  const raw = redact(failure.summary ?? failure.message ?? '')
  const prefix = /^(\d{3})\s+([\s\S]+)$/.exec(raw)
  let description = raw
  try { const value = JSON.parse(prefix?.[2] ?? raw); if (typeof (value?.error?.message ?? value?.message) === 'string') description = value.error?.message ?? value.message } catch { /* Plain diagnostic text is already readable. */ }
  const text = `${failure.code ?? ''} ${description}`, category = failure.category
  const key: FailureKey = failure.code === 'INTERRUPTED' ? 'interrupted' : failure.code === 'ACCOUNT_SIGNED_OUT' ? 'signedOut'
    : /handshake upstream/i.test(text) ? 'tls' : /UND_ERR_CONNECT_TIMEOUT|connect timeout/i.test(text) ? 'connectTimeout'
    : /subscription.*(?:access|plan)|订阅.*(?:失效|过期)/i.test(text) ? 'subscription'
    : category === 'quota-exhausted' || /quota|usage.limit|insufficient.credit|额度|余额/i.test(text) ? 'quota'
    : category === 'rate-limit' || /rate.limit|concurrency.limit|cooldown|429/i.test(text) ? 'limited'
    : /TIMEOUT|idle timeout/i.test(text) ? 'timeout'
    : category === 'auth-unavailable' || /AUTH|ACCOUNT_|401|403/i.test(text) ? 'auth'
    : /TRANSPORT|NETWORK|ECONNRESET|UND_ERR_SOCKET|terminated|unexpected EOF|other side closed/i.test(text) ? 'connection'
    : /EMPTY_RESPONSE|empty.response/i.test(text) ? 'empty' : /INVALID_REQUEST/i.test(text) ? 'invalid' : 'provider'
  return { key, raw: redact(description), status: failure.status ?? (prefix ? Number(prefix[1]) : undefined) }
}
