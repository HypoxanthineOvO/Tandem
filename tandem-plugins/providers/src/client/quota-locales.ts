export const quotaZh = {
  quotaBalance: '余额', quotaUsed: '已使用', quotaRemaining: '剩余', quotaUnavailable: '不可查询', quotaNotConfigured: '未配置查询', quotaUnbounded: '未设上限',
  quotaSampleUnknown: '采样时间未知', quotaSampled: '采样于', quotaUpdateFailed: '上次读数 · 更新失败', quotaStale: '上次读数 · 已过期', quotaResetMissing: '重置时间未提供', quotaReset: '重置于',
  quotaScope_account: '账号', quotaScope_token: '令牌限额', quotaScope_group: '分组', quotaSubscription: '订阅额度', quotaSpend: '累计用量', quotaOfficialBalance: '官方余额', quotaBudget: '额度预算',
  'quotaCoverage_upstream-total': '全账户', 'quotaCoverage_gateway-only': '仅此网关', 'quotaCoverage_local-only': '仅本机记录',
  quotaEstimated: '估算', quotaExpires: '额度有效期', quotaGroup: '计费组', quotaMultiplier: '倍率', quotaEquivalent: '折合额度', quotaApplies_group: '分组', quotaApplies_model: '模型', quotaApplies_token: '令牌',
  quotaUnsupported: '查询接口不支持', quotaAuthRequired: '查询 key 已失效', quotaForbidden: '查询权限不足', quotaRateLimited: '查询暂时限流', quotaNetwork: '查询连接失败', quotaTimeout: '查询超时', quotaSchemaMismatch: '查询数据格式异常', quotaUnmatched: '待关联账号', quotaNotReported: '上游未提供读数',
  quotaRefresh: '刷新', quotaRefreshAll: '刷新全部', quotaNotifications: '启用提醒', quotaThreshold: '提醒阈值', quotaThresholdMetric: '提醒指标', quotaThresholdBelow: '低于', quotaThresholdAbove: '高于', quotaNoThreshold: '不设阈值', quotaCardOnly: '名称与提醒开关',
  quotaPair: '关联账号', quotaRouteAccount: '推理卡标识', quotaCandidate: '额度查询账号', quotaPairFailed: '关联未保存，请检查卡标识及账号配置。', quotaBindingLoadFailed: '无法读取账号关联，请重试。', quotaPairRequired: '待关联账号', quotaSaved: '已保存',
};
export type QuotaKey = keyof typeof quotaZh;
export const quotaEn: Record<QuotaKey, string> = {
  quotaBalance: 'Balance', quotaUsed: 'Used', quotaRemaining: 'Remaining', quotaUnavailable: 'Unavailable', quotaNotConfigured: 'Query not configured', quotaUnbounded: 'No limit set',
  quotaSampleUnknown: 'Sample time unknown', quotaSampled: 'Sampled', quotaUpdateFailed: 'Last reading · update failed', quotaStale: 'Last reading · outdated', quotaResetMissing: 'Reset time not provided', quotaReset: 'Resets',
  quotaScope_account: 'Account', quotaScope_token: 'Token limit', quotaScope_group: 'Group', quotaSubscription: 'Subscription', quotaSpend: 'Usage', quotaOfficialBalance: 'Official balance', quotaBudget: 'Quota budget',
  'quotaCoverage_upstream-total': 'Whole account', 'quotaCoverage_gateway-only': 'This gateway only', 'quotaCoverage_local-only': 'Local records only',
  quotaEstimated: 'Estimated', quotaExpires: 'Quota expiry', quotaGroup: 'Billing group', quotaMultiplier: 'Multiplier', quotaEquivalent: 'Equivalent quota', quotaApplies_group: 'Group', quotaApplies_model: 'Model', quotaApplies_token: 'Token',
  quotaUnsupported: 'Query not supported', quotaAuthRequired: 'Query key expired', quotaForbidden: 'Query permission denied', quotaRateLimited: 'Query rate limited', quotaNetwork: 'Query connection failed', quotaTimeout: 'Query timed out', quotaSchemaMismatch: 'Unexpected query format', quotaUnmatched: 'Account pairing required', quotaNotReported: 'Upstream did not report a reading',
  quotaRefresh: 'Refresh', quotaRefreshAll: 'Refresh all', quotaNotifications: 'Enable reminders', quotaThreshold: 'Warning threshold', quotaThresholdMetric: 'Reminder metric', quotaThresholdBelow: 'Below', quotaThresholdAbove: 'Above', quotaNoThreshold: 'No threshold', quotaCardOnly: 'Name and reminders',
  quotaPair: 'Pair account', quotaRouteAccount: 'Inference card ID', quotaCandidate: 'Quota account', quotaPairFailed: 'Pairing was not saved. Check the card ID and account configuration.', quotaBindingLoadFailed: 'Could not load account bindings. Retry.', quotaPairRequired: 'Account pairing required', quotaSaved: 'Saved',
};
